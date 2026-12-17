import assert from "node:assert/strict";
import test from "node:test";
import { formatAutomationErrorReport } from "@dramabridge/automation-logging";
import {
  reportKuaishouDramaTaskErrorApi,
  reportKuaishouDramaTaskSuccessApi,
} from "../../src/api/task.js";
import type { KuaishouDramaHttpClient } from "../../src/api/http-client.js";
import { KuaishouDramaVariantFailures, kuaishouFailureReport } from "../../src/automation/variant-results.js";
import { findExistingKuaishouDrama } from "../../src/automation/new-existing-drama.js";
import type { KuaishouDramaPublishVariant } from "../../src/shared/types.js";

test("reports original query frames and revenue data for each failed version", async () => {
  const failures = [null, []].map((seriesRevenueList, index) => {
    const variant: KuaishouDramaPublishVariant = {
      kind: index ? "ad-unlock-2" : "ad-unlock", title: "测试剧", saleMode: "观看广告解锁", episodePriceRanges: [],
    };
    try {
      findExistingKuaishouDrama({ successful: true, result: 1, data: { data: [{
        seriesName: variant.title, seriesId: 123 + index, seriesAuditStatus: 2, seriesRevenueList,
      }] } }, variant.title, 3);
    } catch (error) {
      return { variant, error };
    }
    assert.fail("missing monetization must stop the upload");
  });
  const error = new KuaishouDramaVariantFailures([], failures);
  const message = kuaishouFailureReport(formatAutomationErrorReport(error), error, "OTHER");
  let report = "";
  await reportKuaishouDramaTaskErrorApi({
    client: {
      async post(_path, body) {
        report = (body as { errorMessage: string }).errorMessage;
        return { code: 0, data: true } as never;
      },
    },
    accountTaskId: 12, workerId: "worker-test", attemptCount: 3, failStage: "OTHER", errorMessage: message,
  });
  assert.match(report, /未返回有效的售卖方式/);
  assert.doesNotMatch(report, /原因尚未确认/);
  const trace = report.split("【错误堆栈】")[1]!;
  assert.match(trace, /广告版1“测试剧”[\s\S]*seriesId=123; seriesAuditStatus=2; seriesRevenueList=null; expectedCode=2/);
  assert.match(trace, /广告版2“测试剧”[\s\S]*seriesId=124; seriesAuditStatus=2; seriesRevenueList=\[\]; expectedCode=2/);
  assert.equal(trace.match(/at findExistingKuaishouDrama/g)?.length, 2);
});

test("reports a failed Baidu share check without blaming the AI service", async () => {
  const cause = new Error("没有进入分享文件列表。提取尝试=0；重新打开=2；页面路径=/s/1example；"
    + "页面文本=HTTP ERROR 404；原分享链接只读复查（未登录）HTTP 404");
  const failure = new KuaishouDramaVariantFailures([], [{
    variant: { kind: "ad-unlock", title: "测试剧", saleMode: "观看广告解锁", episodePriceRanges: [] },
    error: new Error("快手上传素材准备失败", { cause }),
  }]);
  let report = "";
  await reportKuaishouDramaTaskErrorApi({
    client: {
      async post(_path, body) {
        report = (body as { errorMessage: string }).errorMessage;
        return { code: 0, data: true } as never;
      },
    },
    accountTaskId: 12,
    workerId: "worker-test",
    attemptCount: 3,
    failStage: "UPLOAD_FILE",
    errorMessage: formatAutomationErrorReport(failure),
  });
  assert.match(report, /快手上传素材准备失败[\s\S]*百度网盘没有进入分享文件列表[\s\S]*未登录复查原分享链接返回 HTTP 404/);
  assert.match(report, /核对链接和提取码/);
  assert.match(report, /广告版1“测试剧”[\s\S]*KUAISHOU_DRAMA_PUBLISH_VARIANTS_FAILED/);
  assert.doesNotMatch(report, /模型|配置|已过期|已删除|1example/);
  assert.equal(formatAutomationErrorReport(report), report);
});

test("reports every failed version without truncation or suppressing a closed version tab", async () => {
  const failures = Array.from({ length: 8 }, (_, index) => ({
    variant: {
      kind: index === 0 ? "ad-unlock" : `ad-unlock-${index + 1}`,
      title: `测试剧${index + 1}`,
      saleMode: "观看广告解锁",
      episodePriceRanges: [],
    } as KuaishouDramaPublishVariant,
    error: new Error(index === 1 ? "Target page has been closed" : "视频上传失败".repeat(80)),
  }));
  const message = formatAutomationErrorReport(new KuaishouDramaVariantFailures([], failures), {
    maxLength: 10_000,
  });
  const calls: unknown[] = [];
  const client: KuaishouDramaHttpClient = {
    async post(path, body) {
      assert.ok(path.endsWith("/rpa/report"));
      calls.push(body);
      return { code: 0, data: true } as never;
    },
  };
  await reportKuaishouDramaTaskErrorApi({
    client,
    accountTaskId: 12,
    workerId: "worker-test",
    attemptCount: 3,
    failStage: "UPLOAD_FILE",
    errorMessage: message,
  });
  assert.equal(calls.length, 1);
  const report = calls[0] as { success: boolean; errorMessage: string };
  assert.equal(report.success, false);
  assert.equal(report.errorMessage, message, "report preserves the complete grouped failure message");
  assert.match(report.errorMessage, /视频上传失败/);
  assert.match(report.errorMessage, /任务页面或浏览器已关闭/);
  for (let index = 1; index <= 8; index += 1)
    assert.ok(report.errorMessage.includes(`广告版${index}“测试剧${index}”`));
});

test("reports success with all versions after a successful retry", async () => {
  const calls: unknown[] = [];
  const client: KuaishouDramaHttpClient = {
    async post(_path, body) {
      calls.push(body);
      return { code: 0, data: true } as never;
    },
  };
  await reportKuaishouDramaTaskSuccessApi({
    client,
    accountTaskId: 12,
    workerId: "worker-test",
    attemptCount: 3,
    resultJson: { variants: ["ad-unlock", "ad-unlock-2", "ad-unlock-3"] },
  });
  assert.deepEqual(calls, [
    {
      taskId: 12,
      workerId: "worker-test",
      attemptCount: 3,
      success: true,
      failStage: undefined,
      errorMessage: undefined,
      resultJson: { variants: ["ad-unlock", "ad-unlock-2", "ad-unlock-3"] },
    },
  ]);
});
