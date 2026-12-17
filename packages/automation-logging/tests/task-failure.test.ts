import assert from "node:assert/strict";
import test from "node:test";
import { formatAutomationErrorReport, isBrowserClosedError, withTaskFailureDiagnostics } from "../src/index.js";

test("callback retries preserve stack frames, cause, browser log and a single AI attachment", () => {
  const ai = "【AI 请求内容开始】\n" + JSON.stringify({ prompt: "测试".repeat(5000) }) + "\n【AI 请求内容结束】";
  const cause = new Error("locator.click: Timeout 30000ms\nCall log:\n - waiting for getByText('添加系列剧')");
  cause.stack = cause.message + "\n    at fillSeries (D:\\workspace\\packages\\douyin\\form.ts:10:2)";
  const error = new Error("DOUYIN_DRAMA_SERIES_DIALOG_NOT_OPENED\n" + ai, { cause });
  const summary = formatAutomationErrorReport(error);
  const report = withTaskFailureDiagnostics(summary, error, "FILL_FORM");
  assert.match(report, /^未识别到抖音添加系列剧弹窗/);
  assert.match(report, /【错误堆栈】\n失败阶段：FILL_FORM\nError: DOUYIN_DRAMA_SERIES_DIALOG_NOT_OPENED/);
  assert.match(report, /由以下异常引起\nError: locator.click:[\s\S]*waiting for getByText[\s\S]*at fillSeries \(packages\\douyin\\form.ts:10:2\)/);
  assert.equal(report.split(ai).length, 2);
  assert.equal(formatAutomationErrorReport(report), report);
  assert.doesNotMatch(summary, /【错误堆栈】/);
});

test("callback diagnostics redact secrets, local usernames, signed links and typed values", () => {
  const error = new Error([
    "request failed https://example.org/share?pwd=private1",
    "Authorization: Bearer private2",
    "Cookie: sid=private3; second=private4",
    '{"api_key":"private5","password":"private6"}',
    "sessionToken=private7",
    "Call log:\n  - fill 'private8'",
  ].join("\n"));
  error.stack = error.message + "\n    at load (file:///C:/Users/private9/app/task.js:11:20)";
  const report = withTaskFailureDiagnostics("上传失败 token=private0", error, "UPLOAD_FILE");
  assert.doesNotMatch(report, /private\d|example.org/);
  assert.match(report, /at load \(~\/app\/task.js:11:20\)/);
});

test("a long or cyclic cause does not hide the root frame or change callback classification", () => {
  const root = new Error("Target page has been closed");
  root.stack = "Error\n    at locate (task.ts:12:2)";
  const error = new Error("长".repeat(40_000), { cause: root });
  root.cause = error;
  const report = withTaskFailureDiagnostics("素材校验失败", error, "OTHER");
  assert.ok(report.length <= 10_000);
  assert.match(report, /at locate \(task.ts:12:2\)/);
  assert.equal(isBrowserClosedError(report), false);
  assert.equal(isBrowserClosedError(withTaskFailureDiagnostics(root.message, root, "OTHER")), true);
  assert.equal(withTaskFailureDiagnostics("失败", { get stack() { throw new Error(); } }, "OTHER"), "失败");
});

test("long grouped failures keep error codes, HTTP status and the first frame for each version", () => {
  const failures = Array.from({ length: 8 }, (_, index) => ({
    label: "广告版" + index,
    error: {
      name: "RequestError", code: "ECONNRESET", status: 502,
      message: "请求失败".repeat(2000), stack: "    at upload" + index + " (task.ts:24:5)",
    },
  }));
  const summary = "多版本上传失败\n" + "长".repeat(9800) + "\n错误码：KUAISHOU_DRAMA_PUBLISH_VARIANTS_FAILED";
  const report = withTaskFailureDiagnostics(summary, new Error(summary), "OTHER", failures);
  assert.ok(report.length <= 10_000);
  assert.match(report, /错误码：KUAISHOU_DRAMA_PUBLISH_VARIANTS_FAILED/);
  assert.match(report, /RequestError code=ECONNRESET HTTP 502/);
  for (const index of failures.keys()) assert.ok(report.includes("at upload" + index));
});
