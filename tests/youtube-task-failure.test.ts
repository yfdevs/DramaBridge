import assert from "node:assert/strict";
import test from "node:test";
import { youtubeTaskFailure } from "../src/pages/youtube-drama/task-failure";
import type { YoutubeTask } from "../src/platforms/youtube-drama/service";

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
