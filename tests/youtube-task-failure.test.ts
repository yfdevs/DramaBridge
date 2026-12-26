import assert from "node:assert/strict";
import test from "node:test";
import { youtubeTaskFailure } from "../src/pages/youtube-drama/task-failure";
import type { YoutubeTask } from "../src/platforms/youtube-drama/service";
import { youtubeFailureEvidence, youtubeFailureObservation, youtubeSafeDiagnostic } from "../src/platforms/youtube-drama/task-failure";

test("a lost native status reply explains why files can keep downloading and preserves the exact cause", () => {
  const detail = "RuntimeError: [download-task-status-unavailable] 连续3次无法读取百度网盘客户端下载状态。CdpConnectionError: Runtime.enable 超时（15 秒），网盘客户端未及时响应";
  const task = {status:"failed", progress:{stage:"downloading",failure:{code:"OPERATION_TIMEOUT",detail}}} as YoutubeTask;
  const failure = youtubeTaskFailure(task)!;
  assert.equal(failure.code, "NETDISK_STATUS_UNAVAILABLE");
  assert.match(failure.reason, /仍在传输/);
  assert.match(failure.action, /重试原任务/);
  assert.match(youtubeFailureObservation(failure), /网盘窗口/);
  assert.equal(failure.detail, detail);
});

test("old bridge timeouts at download are explained without blaming the media or Google", () => {
  const detail = "RuntimeError: 桌面桥接请求超时，请检查 DramaBridge 服务";
  const task = {status: "failed", progress: {stage: "downloading", failure: {
    code: "OPERATION_TIMEOUT", title: "操作等待超时", reason: "旧原因", action: "检查服务", detail,
  }}} as YoutubeTask;
  const failure = youtubeTaskFailure(task)!;
  assert.equal(failure.code, "NETDISK_BRIDGE_TIMEOUT");
  assert.match(failure.action, /重试原任务/);
  assert.equal(failure.detail, detail);
  assert.match(youtubeFailureObservation(failure), /本机网盘模块/);
  assert.doesNotMatch(youtubeFailureObservation(failure), /RuntimeError|检查 DramaBridge/);
  const message = "查询下载进度时，桌面端在 35 秒内未返回结果";
  assert.equal(youtubeFailureObservation({...failure, detail: "RuntimeError: [NETDISK_BRIDGE_TIMEOUT] " + message}), message);
  assert.equal(youtubeTaskFailure({...task, progress: {...task.progress, stage: "uploading"}})?.code, "OPERATION_TIMEOUT");
});

test("legacy ffprobe failures show the real command, file and timeout instead of Google advice", () => {
  const detail = String.raw`Command '['ffprobe', '-show_packets', 'D:\work\全集_原片.partial.mp4']' timed out after 30 seconds`;
  const failure = youtubeTaskFailure({status:"failed",error:"无法连接 Google",progress:{stage:"merging",failure:{
    code:"NETWORK_ERROR",title:"无法连接 Google",reason:"旧原因",action:"检查代理",detail,exitCode:1}}} as YoutubeTask)!;
  assert.equal(failure.code,"MEDIA_PROBE_TIMEOUT");
  assert.equal(failure.stage,"merging");
  assert.equal(failure.exitCode,1);
  assert.match(youtubeFailureObservation(failure),/ffprobe 检查「全集_原片.partial.mp4」超过 30 秒/);
  assert.doesNotMatch(failure.title+failure.action,/Google|代理/);
  const encoding = youtubeTaskFailure({status:"failed",error:detail.replace("ffprobe","ffmpeg")} as YoutubeTask)!;
  assert.equal(encoding.code,"MEDIA_PROCESS_TIMEOUT");
  assert.match(youtubeFailureObservation(encoding),/ffmpeg 处理/);
});

test("generic timeouts, local file errors and unknown causes do not imply Google failure", () => {
  for(const [detail,code] of [["Operation timed out after 30 seconds","OPERATION_TIMEOUT"],
    ["TimeoutError: http://127.0.0.1 helper did not respond","OPERATION_TIMEOUT"],
    ["FileNotFoundError: D:/timeout.mp4","FILE_NOT_FOUND"],
    ["PermissionError: access denied","FILE_ACCESS_DENIED"],
    ["RuntimeError: worker exited unexpectedly","PROCESS_FAILED"]]){
    const failure = youtubeTaskFailure({status:"failed",error:"无法连接 Google",progress:{failure:{
      code:"NETWORK_ERROR",title:"无法连接 Google",reason:"old",action:"old",detail}}} as YoutubeTask)!;
    assert.equal(failure.code,code);
    assert.notEqual(failure.title,"无法连接 Google");
  }
});

test("completed, resumed and paused tasks never show a stale saved failure", () => {
  for (const status of ["processing","completed","queued","paused"]){
    assert.equal(youtubeTaskFailure({status,error:"old error",progress:{failure:{code:"NETWORK_ERROR",title:"old"}}} as YoutubeTask),null);
  }
  assert.equal(youtubeTaskFailure({status:"failed",payload:{}} as YoutubeTask)?.code,"PROCESS_FAILED");
});

test("uncertain authorization messages never prove revoked credentials", () => {
  const failure = youtubeTaskFailure({error:"Google 连接失败，当前结果不能证明授权已失效。"} as YoutubeTask)!;
  assert.notEqual(failure.code,"AUTH_INVALID");
  const old = youtubeTaskFailure({status:"failed",error:"无法连接 Google",progress:{failure:{
    code:"NETWORK_ERROR",title:"无法连接 Google",reason:"old",action:"old"}}} as YoutubeTask)!;
  assert.equal(old.code,"PROCESS_FAILED");
  assert.match(old.reason,/没有原始错误/);
});

test("only the terminal exception in the latest attempt can establish a cause", () => {
  const logs = '开始 / 恢复任务\ninvalid_grant\n开始 / 恢复任务\nProxyError recovered\nTraceback (most recent call last):\n  File "worker.py", line 1\nRuntimeError: actual failure\n[失败] 合并视频';
  assert.equal(youtubeFailureEvidence(logs),"RuntimeError: actual failure\n[失败] 合并视频");
  const failure = youtubeTaskFailure({error:"处理程序异常退出",logs} as YoutubeTask)!;
  assert.equal(failure.code,"PROCESS_FAILED");
  const quota = youtubeTaskFailure({error:"处理程序异常退出",progress:{failure:{code:"PROCESS_FAILED",title:"old",reason:"old",action:"old",detail:"RuntimeError: current error"}},logs:"开始 / 恢复任务\nVideo uploads per day\nRuntimeError: current error"} as YoutubeTask)!;
  assert.equal(quota.code,"PROCESS_FAILED");
});

test("diagnostics redact credentials while retaining useful tool paths", () => {
  const value = youtubeSafeDiagnostic('Bearer FAKE_SECRET {"refresh_token":"FAKE_REFRESH"} https://user:pass@proxy.example.com/?token=FAKE_QUERY D:/work/video.mp4');
  assert.doesNotMatch(value,/FAKE_SECRET|FAKE_REFRESH|user:pass|FAKE_QUERY/);
  assert.match(value,/D:\/work\/video.mp4/);
});

test("saved locator timeouts are corrected from network failures to browser form failures",()=>{
  const failure=youtubeTaskFailure({error:"无法连接 Google",progress:{failure:{code:"NETWORK_ERROR",title:"无法连接 Google",
    reason:"旧分类",action:"检查代理",detail:"locator.click: Timeout 30000ms exceeded. waiting for radio"}}} as YoutubeTask)!;
  assert.equal(failure.code,"BROWSER_FORM_ERROR");
  assert.match(failure.action,/草稿/);
});

test("old exit-code failures expose authorization cause without showing raw logs", () => {
  const task = {error: "分离 / 上传程序退出，代码 1。请查看下方执行日志后重试", logs:
    "开始 / 恢复任务\n已生成视频\ntoken 已失效，需要重新授权…", progress: {stage: "authorizing"}} as YoutubeTask;
  const failure = youtubeTaskFailure(task)!;
  assert.equal(failure.code, "AUTH_INVALID");
  assert.match(failure.action, /账号管理/);
  assert.doesNotMatch(failure.reason + failure.action, /下方|执行日志/);
  assert.equal(youtubeTaskFailure({...task,error:null}), null);
});

test("old messages from earlier attempts do not mislabel the latest failure", () => {
  const task = {error:"分离 / 上传程序退出，代码 1",logs:
    "开始 / 恢复任务\ninvalid_grant\n开始 / 恢复任务\nunknown error"} as YoutubeTask;
  assert.equal(youtubeTaskFailure(task)?.code, "PROCESS_FAILED");
  const structured = {code:"NETWORK_ERROR",title:"连接失败",reason:"网络中断",action:"检查代理"};
  assert.deepEqual(youtubeTaskFailure({...task,progress:{failure:structured}}), structured);
});

test("a legacy upload-session title retains its category and recovery instructions", () => {
  const task = {error:"上传会话无法恢复",logs:"开始 / 恢复任务\ninvalid_grant"} as YoutubeTask;
  const failure=youtubeTaskFailure(task)!;
  assert.equal(failure.code,"UPLOAD_SESSION_INVALID");
  assert.equal(failure.stage,"uploading");
  assert.match(failure.action,/YouTube Studio/);
  assert.match(failure.action,/避免重复上传/);
});

test("local material disks and Baidu cloud capacity keep separate task feedback", () => {
  const local = youtubeTaskFailure({error:"[BAIDU_NETDISK_DISK_FULL] 本地素材盘空间不足",progress:{stage:"downloading"}} as YoutubeTask)!;
  assert.equal(local.code, "MATERIAL_DISK_FULL");
  assert.match(local.title, /本地素材盘/);
  assert.match(local.action, /素材目录/);
  const cloud = youtubeTaskFailure({error:"YouTube 上传额度不足",progress:{failure:{code:"QUOTA_EXCEEDED",title:"YouTube 上传额度不足",reason:"旧分类",action:"旧建议",detail:"[BAIDU_NETDISK_CLOUD_FULL] 百度网盘云端空间不足，quotaExceeded"}}} as YoutubeTask)!;
  assert.equal(cloud.code, "NETDISK_CLOUD_FULL");
  assert.match(cloud.title, /百度网盘云端空间不足/);
  assert.doesNotMatch(cloud.title + cloud.reason + cloud.action, /Google|YouTube|本地磁盘/);
});

test("legacy Demucs fast fail shows the native exit code and leaves other processes alone", () => {
  const task = {status: "failed", progress: {stage: "separating", failure: {
    code: "PROCESS_FAILED", exitCode: 1,
    detail: "demucs 分离失败：Command ['python.exe', 'separation_worker.py'] returned non-zero exit status 3221226505.",
  }}} as YoutubeTask;
  const failure = youtubeTaskFailure(task)!;
  assert.equal(failure.code, "DEMUCS_FAST_FAIL");
  assert.equal(failure.exitCode, 3221226505);
  assert.match(failure.reason, /0xC0000409/);
  task.progress!.failure!.detail = "ffmpeg returned non-zero exit status 3221226505.";
  assert.notEqual(youtubeTaskFailure(task)?.code, "DEMUCS_FAST_FAIL");
});

test("legacy Baidu extraction failure shows the archive and errno instead of the JS stack", () => {
  const detail = "RuntimeError: 转存分享目录与扫描素材：Error: 网盘解压失败：十元饭堂关门以后-网盘资料.zip；errno=31189 \n    at a (<anonymous>:845:42)\n    at async <anonymous>:823:25";
  const task = {status: "failed", progress: {stage: "downloading", failure: {code: "PROCESS_FAILED", detail}}} as YoutubeTask;
  const failure = youtubeTaskFailure(task)!;
  assert.equal(failure.code, "NETDISK_ARCHIVE_FAILED");
  assert.equal(youtubeFailureObservation(failure), "网盘解压失败：十元饭堂关门以后-网盘资料.zip；errno=31189");
  assert.equal(failure.detail, detail);
  assert.match(youtubeFailureEvidence(detail), /errno=31189/);
});
