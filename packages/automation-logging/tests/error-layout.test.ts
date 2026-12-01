import assert from "node:assert/strict";
import test from "node:test";
import { formatErrorMessageLayout, formatGroupedFailureReport, formatUserFacingError } from "../src/error-layout.js";
import { formatAutomationErrorReport } from "../src/index.js";

test("errors preserve paragraphs, list candidate files, and remain stable on repeat formatting", () => {
  const report = formatAutomationErrorReport("[poster-candidates-ambiguous] 根目录图片已下载，但无法确定唯一竖版封面。候选：a.png(1086×1448)、b.png(1086×1448)");
  assert.match(report, /原因：[\s\S]*处理建议：[\s\S]*候选图片：\n- a.png\(1086×1448\)\n- b.png\(1086×1448\)/);
  assert.match(report, /\n错误码：poster-candidates-ambiguous$/);
  assert.equal(formatAutomationErrorReport(report), report);
  assert.equal(formatErrorMessageLayout(report), report);
});

test("different reasons keep their affected versions and identical reasons appear only once", () => {
  const report = formatGroupedFailureReport("成功 1/4 个版本", [
    { label: "广告版1", reason: "缺少封面" }, { label: "广告版2", reason: "缺少封面" }, { label: "广告版3", reason: "登录已过期" },
  ]);
  assert.equal(report.split("缺少封面").length - 1, 1);
  assert.match(report, /失败原因 1（2 个版本）：\n缺少封面\n受影响版本：\n- 广告版1\n- 广告版2/);
  assert.match(report, /失败原因 2（1 个版本）：\n登录已过期\n受影响版本：\n- 广告版3/);
});

test("formatting preserves URLs, Windows paths and explicit line breaks", () => {
  const report = "任务失败\r\n\r\n文件：D:\\素材\\封面.png\r\n链接：https://example.com/file.png?key=1&x=2";
  assert.equal(formatErrorMessageLayout(report), report.replace(/\r\n/g, "\n"));
});

test("unconfirmed errors never invent a cause and keep technical information last", () => {
  const report = formatAutomationErrorReport(new Error("Unexpected response shape xyz"));
  assert.match(report, /原因尚未确认/);
  assert.match(report, /处理建议：[\s\S]*技术信息：Unexpected response shape xyz/);
  assert.equal(formatAutomationErrorReport(report), report);
});

test("result callback schema errors explain that uploading may already have succeeded", () => {
  const report = formatAutomationErrorReport("成功版本需包含对应coverUrl、shareUrl：0");
  assert.match(report, /任务结果保存失败/);
  assert.match(report, /不代表视频上传失败/);
  assert.match(report, /先核对平台上的实际上传结果/);
});

test("disk and missing-file errors explain concrete recovery steps", () => {
  assert.match(formatAutomationErrorReport("ENOSPC: no space left on device"), /磁盘空间不足[\s\S]*处理建议：/);
  assert.match(formatAutomationErrorReport("ENOENT: no such file or directory D:/素材/1.mp4"), /检查文件是否已下载、移动或删除[\s\S]*文件详情：/);
});

test("browser notifications explain raw exceptions without inventing the reason", () => {
  assert.match(formatUserFacingError("fetch failed"), /无法连接服务[\s\S]*处理建议：[\s\S]*技术信息：fetch failed/);
  assert.match(formatUserFacingError("Unexpected response xyz"), /原因尚未确认[\s\S]*技术信息：Unexpected response xyz/);
  assert.match(formatUserFacingError("ETIMEDOUT"), /等待页面或服务响应超时/);
});
