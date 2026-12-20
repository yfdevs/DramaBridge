import assert from "node:assert/strict";
import test from "node:test";

import { formatAutomationErrorReport } from "../src/index.js";
import { formatGroupedFailureReport, formatUserFacingError } from "../src/error-layout.js";

test("爱奇艺错误保留字段名、素材进度和待核对提醒", () => {
  assert.match(formatAutomationErrorReport("IQIYI_DRAMA_FORM_INVALID: 是否纳逗Pro专区IP：不可为空"),
    /是否纳逗Pro专区IP：不可为空/u);
  assert.match(formatAutomationErrorReport("IQIYI_DRAMA_MATERIAL_PREPARATION_TIMEOUT: 工程图识别（已检查 4/8）"),
    /爱奇艺素材准备超时.*工程图识别/u);
  assert.match(formatAutomationErrorReport("IQIYI_DRAMA_SUBMIT_RESULT_UNCONFIRMED: 请先到项目管理核对"),
    /提交结果待核对.*请先到项目管理核对/u);
});

test("all platform reports preserve complete AI request blocks through wrapping, grouping and repeated formatting", () => {
  const prompt = "完整提示词。包含 HTTP 403 和 SOME_FAKE_ERROR，不能参与错误识别。\n".repeat(100);
  const diagnostic = `【AI 请求内容开始】\n${JSON.stringify({ 提示词: prompt, 文件名: "封面.jpg", 百度网盘路径: "/短剧/原图/封面.jpg" }, null, 2)}\n【AI 请求内容结束】`;
  for (const prefix of ["KUAISHOU_DRAMA", "IQIYI_DRAMA", "BAIDU_DRAMA", "TAOBAO_DRAMA", "TENCENT_HUOLONG_DRAMA", "QQ_DRAMA"]) {
    const cause = new Error(`DRAMA_AI_IMAGE_GENERATION_FAILED: HTTP 400; InputImageSensitiveContentDetected\n${diagnostic}`);
    const error = new Error(`${prefix}_AI_COVER_GENERATION_FAILED: ${cause.message}`, { cause });
    const report = formatAutomationErrorReport(error, { maxLength: 200 });
    assert.ok(report.includes(diagnostic), prefix);
    assert.equal(report.split("【AI 请求内容开始】").length, 2, "deduplicates wrapped diagnostics");
    assert.doesNotMatch(report.split("【AI 请求内容开始】")[0], /HTTP 403|SOME_FAKE_ERROR/);
    assert.equal(formatAutomationErrorReport(report, { maxLength: 200 }), report);
    assert.ok(formatUserFacingError(report).includes(diagnostic));
    const grouped = formatGroupedFailureReport("多版本失败", [{ label: "广告版1", reason: report }]);
    assert.ok(grouped.includes(diagnostic));
    assert.ok(formatAutomationErrorReport(grouped).includes(diagnostic));
  }
});

test("Kuaishou crop failures name the upload problem and retain file diagnostics", () => {
  const report = formatAutomationErrorReport(new Error('KUAISHOU_DRAMA_IMAGE_CROP_DIALOG_NOT_FOUND: short drama cover; state={"readable":"NotReadableError"}'));
  assert.match(report, /快手封面裁剪窗口未出现/);
  assert.match(report, /NotReadableError/);
  assert.doesNotMatch(report, /原因尚未确认/);
  assert.match(report, /文件读取诊断/);
});

test("netdisk connection reports explain recovery for new and historical port errors", () => {
  for (const error of [
    new Error("端口 9337 不是可用百度网盘 CDP。请在百度网盘服务页点击启动并连接"),
    new Error("BAIDU_NETDISK_CLIENT_RESTART_REQUIRED: connection unavailable"),
  ]) {
    const report = formatAutomationErrorReport(error);
    assert.match(report, /无法连接百度网盘客户端/);
    assert.match(report, /顶部.*网盘.*连接管理/);
    assert.match(report, /启动并连接.*重启连接.*登录.*重试失败任务/);
    assert.doesNotMatch(report, /9337|不是可用|CDP/);
  }
});

test("keeps report details and codes without a trailing Chinese full stop", () => {
  assert.equal(formatAutomationErrorReport("上传失败，请检查文件。"), "上传失败，请检查文件");
  assert.match(formatAutomationErrorReport("IQIYI_DRAMA_FORM_INVALID: 演员姓名不能为空。"), /爱奇艺提交表单校验未通过：演员姓名不能为空[\s\S]*处理建议：[\s\S]*错误码：IQIYI_DRAMA_FORM_INVALID/);
});

test("formats nested iQiyi AI cover failures with the real cause", () => {
  const cause = new Error(
    "IQIYI_DRAMA_AI_COVER_TEXT_VALIDATION_FAILED: 剧名不准确；检测到剧名以外的文字",
  );
  const error = Object.assign(new Error("IQIYI_DRAMA_AI_COVER_GENERATION_FAILED"), { cause });

  assert.equal(
    formatAutomationErrorReport(error),
    "爱奇艺 AI 横版封面生成失败\n根因：AI 横版封面文字验收未通过：剧名不准确；检测到剧名以外的文字\n" +
      "处理建议：检查生成封面上的剧名和文字是否正确，修正剧目资料或更换封面后重试\n" +
      "错误码：IQIYI_DRAMA_AI_COVER_GENERATION_FAILED → IQIYI_DRAMA_AI_COVER_TEXT_VALIDATION_FAILED",
  );
});

test("turns an AI provider HTTP error into an actionable Chinese report", () => {
  const cause = new Error("DRAMA_AI_IMAGE_GENERATION_FAILED: HTTP 401; invalid api key");
  const error = Object.assign(new Error("IQIYI_DRAMA_AI_COVER_GENERATION_FAILED"), { cause });

  assert.equal(
    formatAutomationErrorReport(error),
    "爱奇艺 AI 横版封面生成失败\n根因：AI 图片生成服务调用失败：服务鉴权失败（HTTP 401），请检查 API Key\n服务返回：invalid api key\n" +
      "错误码：IQIYI_DRAMA_AI_COVER_GENERATION_FAILED → DRAMA_AI_IMAGE_GENERATION_FAILED",
  );
});

test("keeps structured AI provider rejection details and the SDK fallback status", () => {
  const fallback = Object.assign(new Error('404 status code (no body)'), { status: 404 });
  const error = Object.assign(new Error(
    'DRAMA_AI_IMAGE_GENERATION_FAILED: HTTP 400; ' + JSON.stringify({ error: {
      code: 'InvalidParameter', message: 'size must be at least 3686400 pixels', param: 'size',
    } }),
  ), { cause: fallback });
  const report = formatAutomationErrorReport(error);
  assert.match(report, /HTTP 400[\s\S]*服务返回：size must be at least 3686400 pixels；InvalidParameter；size/);
  assert.match(report, /根因：未找到请求的资源（HTTP 404）[\s\S]*服务返回：status code \(no body\)/);
  assert.equal(formatAutomationErrorReport(report), report);
});

test("keeps probe status separate from download failure and explicit share rejection", () => {
  for (const status of [200, 302, 403, 404, 500]) {
    const report = formatAutomationErrorReport("没有进入分享文件列表。原分享链接只读复查（未登录）HTTP " + status);
    assert.ok(report.includes("未登录复查原分享链接返回 HTTP " + status));
    assert.equal(formatAutomationErrorReport(report), report);
    assert.doesNotMatch(report, /模型|已过期|已删除|服务请求失败/);
  }
  assert.match(formatAutomationErrorReport("分享链接不可用：分享文件已过期"), /分享文件已过期/);
  assert.match(formatAutomationErrorReport("百度网盘接口 HTTP 404：/share/list；method=GET"), /百度网盘接口请求失败.*HTTP 404/);
});

test("identifies downloads and platform requests without guessing a model or leaking URL parameters", () => {
  for (const [prefix, description] of [
    ["KUAISHOU_DRAMA_ASSET_DOWNLOAD_FAILED:", "快手素材下载"],
    ["IQIYI_DRAMA_ASSET_DOWNLOAD_FAILED:", "爱奇艺素材下载"],
    ["TENCENT_HUOLONG_DRAMA_ASSET_DOWNLOAD_FAILED:", "腾讯火龙漫剧素材下载"],
    ["DOUYIN_DRAMA_MATERIAL_DOWNLOAD_FAILED:", "抖音素材下载"],
    ["BAIDU_DRAMA_MATERIAL_DOWNLOAD_FAILED:", "百度素材下载"],
    ["MEITUAN_ASSET_DOWNLOAD_FAILED:", "美团素材下载"],
    ["TAOBAO_DRAMA_RANK_IMAGE_DOWNLOAD_FAILED:", "淘宝短剧榜单图片下载"],
    ["DRAMA_AI_IMAGE_DOWNLOAD_FAILED:", "AI 生成图片下载"],
    ["[remote-file-download-failed]", "远程素材下载"],
    ["Failed to download asset:", "素材下载"],
    ["获取拼多多主播列表失败：", "获取拼多多主播列表失败"],
    ["视频号剧集统计数据请求失败：", "视频号剧集统计数据请求失败"],
  ]) {
    const report = formatAutomationErrorReport(prefix + " HTTP 404: https://example.org/a?pwd=SECRET_URL_TOKEN");
    assert.ok(report.includes(description), report);
    assert.match(report, /HTTP 404/);
    assert.doesNotMatch(report, /模型|服务配置|SECRET|pwd=/);
    assert.equal(formatAutomationErrorReport(report), report);
  }
  assert.match(formatAutomationErrorReport("WEIBO_DRAMA_ACCOUNT_CONFIG_REQUEST_FAILED: status=401"), /微博账号配置请求失败.*HTTP 401/);
  assert.match(formatAutomationErrorReport("TAOBAO_DRAMA_COVER_DOWNLOAD_FAILED: status=404"), /淘宝短剧封面下载失败.*HTTP 404/);
  assert.doesNotMatch(formatAutomationErrorReport("KUAISHOU_DRAMA_EXISTING_STATUS_UNKNOWN: title=测试; status=404"), /HTTP|模型/);
});

test("ordinary HTTP failures never infer API keys, quota or a missing model", () => {
  for (const status of [400, 401, 403, 404, 422, 429, 503]) {
    const report = formatAutomationErrorReport("HTTP " + status);
    assert.ok(report.includes("HTTP " + status));
    assert.doesNotMatch(report, /API Key|额度|模型|服务配置/);
  }
  assert.doesNotMatch(formatAutomationErrorReport("Unauthorized"), /API Key/);
  assert.doesNotMatch(formatAutomationErrorReport("HTTP 200; invalid response"), /请求失败（HTTP 200）/);
  assert.match(formatAutomationErrorReport("DRAMA_AI_IMAGE_GENERATION_FAILED: HTTP 404; model_not_found"), /服务返回：model_not_found/);
});

test("keeps plain text, truncated JSON and empty AI provider responses", () => {
  for (const response of ['unsupported image size', '{"error":{"message":"size too small']) {
    const report = formatAutomationErrorReport(`DRAMA_AI_IMAGE_GENERATION_FAILED: HTTP 400; ${response}`);
    assert.ok(report.includes(`服务返回：${response}`));
  }
  assert.doesNotMatch(formatAutomationErrorReport('DRAMA_AI_IMAGE_GENERATION_FAILED: HTTP 400;'), /服务返回/);
  assert.match(formatAutomationErrorReport('DRAMA_AI_IMAGE_BATCH_FAILED: HTTP 400; invalid batch'), /AI 批量图片生成服务调用失败.*服务返回：invalid batch/);
});

test("explains the closed endpoint returned by the failed Taobao cover tasks", () => {
  const response = { error: {
    code: "InvalidEndpoint.ClosedEndpoint",
    message: "The request targeted an endpoint that is currently closed or temporarily unavailable. Request id: test-request-624",
    param: "", type: "Bad Request",
  } };
  const error = Object.assign(new Error("TAOBAO_DRAMA_AI_COVER_GENERATION_FAILED"), {
    cause: Object.assign(new Error(`DRAMA_AI_IMAGE_GENERATION_FAILED: HTTP 400; ${JSON.stringify(response)}`), {
      cause: Object.assign(new Error("404 status code (no body)"), { status: 404 }),
    }),
  });
  const report = formatAutomationErrorReport(error);
  assert.match(report, /淘宝短剧 AI 封面生成失败/);
  assert.match(report, /图片模型端点已关闭或暂时不可用/);
  assert.match(report, /InvalidEndpoint\.ClosedEndpoint/);
  assert.match(report, /test-request-624/);
  assert.match(report, /HTTP 400/);
  assert.match(report, /HTTP 404/);
});

test("formats common Playwright timeouts and removes call logs", () => {
  assert.equal(
    formatAutomationErrorReport(
      "locator.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button')",
    ),
    "页面或服务响应超时（等待 30 秒），请检查网络和当前页面后重试",
  );
});

test("keeps an existing Chinese error detail and appends its diagnostic code", () => {
  assert.equal(
    formatAutomationErrorReport("IQIYI_DRAMA_FORM_INVALID: 演员姓名不能为空"),
    "爱奇艺提交表单校验未通过：演员姓名不能为空\n处理建议：打开对应平台的任务页面，按页面提示补齐或修改资料后重试\n错误码：IQIYI_DRAMA_FORM_INVALID",
  );
});

test("explains a Baidu cover upload that never becomes confirmable", () => {
  const report = formatAutomationErrorReport(
    'BAIDU_DRAMA_COVER_CONFIRM_NOT_READY: file=cover.jpg dialog="本地图片 0张上传成功 去编辑 确认"',
  );
  assert.match(report, /^百度封面上传未完成，图片选择后仍显示 0 张上传成功/);
  assert.match(report, /错误码：BAIDU_DRAMA_COVER_CONFIRM_NOT_READY/);
});

test("keeps Taobao collection rejection and uncertain receipt diagnostics distinct", () => {
  const rejected = formatAutomationErrorReport("TAOBAO_DRAMA_COLLECTION_CREATE_REJECTED: 备案材料不完整");
  assert.match(rejected, /淘宝返回：备案材料不完整/);
  const pending = formatAutomationErrorReport("TAOBAO_DRAMA_COLLECTION_CREATE_RESULT_NOT_RECOGNIZED: 创建接口返回 HTTP 503");
  assert.match(pending, /创建结果待核实，未重复提交[\s\S]*创建接口返回 HTTP 503/);
  assert.doesNotMatch(pending, /淘宝未通过|重试|模型/);
});

test("explains a Taobao video rejection without suggesting a retry", () => {
  const report = formatAutomationErrorReport(
    "TAOBAO_DRAMA_VIDEO_UPLOAD_REJECTED: 上传失败 上传视频的宽高是720x1280不符合要求，视频宽高均要大于1080 我知道了",
  );

  assert.match(report, /淘宝拒绝上传视频/);
  assert.match(report, /不会自动删除或重新上传/);
  assert.match(report, /720x1280/);
  assert.match(report, /错误码：TAOBAO_DRAMA_VIDEO_UPLOAD_REJECTED/);
});

test("removes unknown internal prefixes and remains stable when formatted twice", () => {
  const formatted = formatAutomationErrorReport("[local-video-invalid] 第 3 集视频不存在");
  assert.match(formatted, /第 3 集视频不存在[\s\S]*处理建议：[\s\S]*错误码：local-video-invalid/);
  assert.equal(formatAutomationErrorReport(formatted), formatted);
});

test("explains exhausted Douyin episode delete-and-reupload attempts", () => {
  const report = formatAutomationErrorReport(
    'DOUYIN_DRAMA_EPISODE_UPLOAD_REUPLOADS_EXHAUSTED: file="一颗榴莲，撕开保姆真面目-第3集.mp4"; reuploadAttempts=5; maximum=5',
  );

  assert.match(report, /第 3 集视频/);
  assert.match(report, /自动删除并重新上传 5 次/);
  assert.match(report, /检查该集源视频能否正常播放/);
  assert.match(report, /错误码：DOUYIN_DRAMA_EPISODE_UPLOAD_REUPLOADS_EXHAUSTED/);
});

test("reports a corrupt Douyin source episode with actionable file details", () => {
  const report = formatAutomationErrorReport(
    'DOUYIN_DRAMA_EPISODE_VIDEO_INVALID: episode=40; file="末世宿舍：羁绊求生！-第40集.mp4"; ' +
      'source="D:\\BaiduNetdiskDownload\\末世宿舍：羁绊求生！\\末世宿舍：羁绊求生！ - 第40集.mp4"; ' +
      'sizeBytes=151866597; reason=moov-atom-not-found',
  );

  assert.match(report, /第 40 集视频/);
  assert.match(report, /MP4 缺少 moov 索引/);
  assert.match(report, /144\.83 MiB（151866597 字节）/);
  assert.match(report, /BaiduNetdiskDownload/);
  assert.match(report, /错误码：DOUYIN_DRAMA_EPISODE_VIDEO_INVALID/);
});

test("explains that a configured Douyin contract is disabled and lists selectable contracts", () => {
  const report = formatAutomationErrorReport(
    'DOUYIN_DRAMA_REQUIRED_CONTRACT_DISABLED: contractId=CT20260521191189; ' +
      'requested="CT20260521191189 【明星说】漫剧合作协议（框架）"; ' +
      'available=["CT20260928151015 漫剧合作协议（对公签约-番茄 IP 改编）"]',
  );

  assert.match(report, /当前在抖音页面中为灰色不可选/u);
  assert.match(report, /未点击该合同/u);
  assert.match(report, /当前页面可选合同：CT20260928151015/u);
  assert.match(report, /任务后台改为适用于当前作品类型的可选合同/u);
  assert.match(report, /错误码：DOUYIN_DRAMA_REQUIRED_CONTRACT_DISABLED/u);
  assert.match(report, /请上报错误并提供任务编号及合同信息/u);
});

test("distinguishes a stuck Douyin contract dropdown from an unavailable contract", () => {
  const report = formatAutomationErrorReport("DOUYIN_DRAMA_DROPDOWN_NOT_CLOSED: contract");
  assert.match(report, /绑定合同下拉列表未能关闭/u);
  assert.match(report, /无法判断合同是否被禁用或不存在/u);
  assert.match(report, /请上报错误/u);
  assert.doesNotMatch(report, /技术信息：/u);
  assert.match(report, /错误码：DOUYIN_DRAMA_DROPDOWN_NOT_CLOSED/u);
  assert.equal(formatAutomationErrorReport(report), report);
});

test("includes configured Douyin contract identity in missing and disabled reports", () => {
  for (const identity of ["contractId=CT123", "contractName=测试合同"]) {
    const report = formatAutomationErrorReport(
      `DOUYIN_DRAMA_REQUIRED_CONTRACT_NOT_FOUND: ${identity}; observed=[]`,
    );
    assert.match(report, /“(?:CT123|测试合同)”未出现在当前抖音账号的合同列表中/u);
    assert.match(report, /请上报错误并提供任务编号及合同信息/u);
  }
  const report = formatAutomationErrorReport(
    'DOUYIN_DRAMA_REQUIRED_CONTRACT_DISABLED: contractName=测试合同; observed=["测试合同"]',
  );
  assert.match(report, /“测试合同”当前在抖音页面中为灰色不可选/u);
  assert.doesNotMatch(report, /当前页面没有可用合同/u);
});

test("explains that a short Douyin episode is not retried", () => {
  const report = formatAutomationErrorReport(
    'DOUYIN_DRAMA_EPISODE_DURATION_TOO_SHORT: file="测试剧-第3集.mp4"; duration=00:00:29; minimumSeconds=30',
  );

  assert.match(report, /第 3 集视频/);
  assert.match(report, /不足 30 秒/);
  assert.match(report, /不会自动删除或重传/);
  assert.match(report, /错误码：DOUYIN_DRAMA_EPISODE_DURATION_TOO_SHORT/);
});

test("explains a disabled Douyin scheduled publish hour", () => {
  assert.equal(
    formatAutomationErrorReport(
      "DOUYIN_DRAMA_SCHEDULED_PUBLISH_TIME_DISABLED: column=0; value=18",
    ),
    "平台当前不允许选择定时发布小时“18”。该时间可能已过、距离当前时间太近，或超出平台允许的预约范围，请调整发布时间后重新执行任务" +
      "（错误码：DOUYIN_DRAMA_SCHEDULED_PUBLISH_TIME_DISABLED）",
  );
});

test("explains a disabled Douyin scheduled publish date", () => {
  assert.equal(
    formatAutomationErrorReport("DOUYIN_DRAMA_SCHEDULED_PUBLISH_DATE_DISABLED: 2026-10-03"),
    "平台当前不允许选择定时发布日期“2026-10-03”。抖音要求发布时间至少晚于当前时间 72 小时，" +
      "系统会将过近日期按整天顺延后重试（错误码：DOUYIN_DRAMA_SCHEDULED_PUBLISH_DATE_DISABLED）",
  );
});
