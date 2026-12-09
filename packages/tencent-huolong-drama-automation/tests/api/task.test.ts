// oxlint-disable typescript/no-floating-promises
import assert from "node:assert/strict";
import test from "node:test";

import type { TencentHuolongHttpClient } from "../../src/api/http-client.js";
import {
  claimNextTencentHuolongDramaTaskApi,
  reportTencentHuolongDramaTaskErrorApi,
  reportTencentHuolongDramaTaskSuccessApi,
  normalizeClaimedTencentHuolongDramaTask,
} from "../../src/api/task.js";
import { createTencentHuolongTaskFixture } from "../fixtures/task-fixture.js";

test("preserves explicit backend period and normalizes costume boolean", () => {
  const fixture = createTencentHuolongTaskFixture();
  const task = normalizeClaimedTencentHuolongDramaTask({ claimed: {
    accountTaskId: fixture.accountTaskId,
    workerId: "test-worker",
    attemptCount: 2,
    originalTitle: fixture.originalTitle,
    payloadJson: {
        payloadSchemaVersion: 4, tencentHuolongPlaylet: { ...fixture.playlet, era: "古代", isCostume: true } },
  } });
  assert.equal(task.playlet.era, "古代");
  assert.equal(task.playlet.isCostume, "是");
});

test("keeps legacy production proofs in copyright and uses bundled declarations", () => {
  const fixture = createTencentHuolongTaskFixture();
  for (const explicitProofs of [undefined, ["explicit.pdf"]]) {
    const task = normalizeClaimedTencentHuolongDramaTask({ claimed: {
      accountTaskId: fixture.accountTaskId,
    workerId: "test-worker",
    attemptCount: 2,
      originalTitle: fixture.originalTitle,
      payloadJson: {
        payloadSchemaVersion: 4,
        tencentHuolongPlaylet: { ...fixture.playlet, copyrightProofFiles: explicitProofs },
        copyright: { productionProofFiles: ["old-production.pdf"], licenseProofFiles: ["license.pdf"] },
        tencentContractFiles: [],
        aiProductionProofFiles: [],
      },
    } });
    assert.deepEqual(task.playlet.copyrightProofFiles, [...(explicitProofs ?? ["old-production.pdf"]), "license.pdf"]);
    assert.equal(task.playlet.nonInfringementCommitmentFiles, undefined);
    assert.equal(task.playlet.aiProductionProofFiles, undefined);
  }
});

test("lists and claims a Tencent Huolong task through the real API contract", async () => {
  const fixture = createTencentHuolongTaskFixture();
  const calls: Array<{ path: string; payload: unknown }> = [];
  const client: TencentHuolongHttpClient = {
    async post(path, payload) {
      calls.push({ path, payload });
      if (path.endsWith("/accountTask/page")) {
        return {
          code: 0,
          msg: "操作成功",
          data: {
            total: 1,
            data: [{
              id: fixture.accountTaskId,
              dramaId: fixture.dramaId,
              accountId: fixture.accountId,
              accountName: fixture.accountName,
              status: "READY",
              originalTitle: fixture.originalTitle,
            }],
          },
        } as never;
      }
      if (path.endsWith("/rpa/claim")) {
        return {
          code: 0,
          msg: "操作成功",
          data: {
            accountTaskId: fixture.accountTaskId,
    workerId: "test-worker",
    attemptCount: 2,
            accountId: fixture.accountId,
            originalTitle: fixture.originalTitle,
            payloadJson: {
        payloadSchemaVersion: 4,
              name: fixture.playlet.title,
              summary: fixture.playlet.summary,
              episodeCount: fixture.playlet.episodeCount,
              baiduPanResourceLink: fixture.playlet.baiduPanResourceLink,
              productionCost: { proofFiles: fixture.playlet.costAnalysisFiles },
              copyright: {
                licenseProofFiles: ["contract.pdf", "authorization.pdf"],
                productionProofFiles: ["rights.pdf", "rights-2.pdf"],
              },
              aiProductionProofFiles: ["ai.pdf"],
              production: { processFiles: fixture.playlet.productionProcessFiles },
              tencentHuolongPlaylet: {
                protagonistName: fixture.playlet.protagonistName,
                isAiRealPersonShortDrama: false,
                themeType: fixture.playlet.themeType,
                keywords: fixture.playlet.keywords,
              },
            },
          },
        } as never;
      }
      throw new Error(`unexpected path: ${path}`);
    },
  };

  const task = await claimNextTencentHuolongDramaTaskApi({
    client,
    runtimeOptions: {
      accountId: fixture.accountId,
      workerId: "test-worker",
      accountName: fixture.accountName,
    },
  });

  assert.ok(task);
  assert.equal(task.accountTaskId, fixture.accountTaskId);
  assert.equal(task.dramaId, fixture.dramaId);
  assert.equal(task.accountId, fixture.accountId);
  assert.equal(task.playlet.isAiRealPersonShortDrama, "否");
  assert.deepEqual(task.playlet.keywords, ["都市", "情感"]);
  assert.deepEqual(task.playlet.costAnalysisFiles, fixture.playlet.costAnalysisFiles);
  assert.deepEqual(task.playlet.copyrightProofFiles, ["contract.pdf", "authorization.pdf"]);
  assert.deepEqual(task.playlet.nonInfringementCommitmentFiles, ["rights.pdf", "rights-2.pdf"]);
  assert.deepEqual(task.playlet.aiProductionProofFiles, ["ai.pdf"]);
  assert.deepEqual(task.playlet.productionProcessFiles, fixture.playlet.productionProcessFiles);
  assert.deepEqual(calls, [
    {
      path: "/dramaAiRpa/tencent/accountTask/page",
      payload: {
        page: 1,
        pageSize: 100,
        dramaId: null,
        originalTitle: null,
        accountId: fixture.accountId,
        accountName: null,
        status: "READY",
        auditStatus: null,
      },
    },
    {
      path: "/dramaAiRpa/tencent/rpa/claim",
      payload: { accountTaskId: fixture.accountTaskId, workerId: "test-worker" },
    },
  ]);
});

test("reports Tencent Huolong results with taskId and success", async () => {
  const calls: Array<{ path: string; payload: Record<string, unknown> }> = [];
  const client: TencentHuolongHttpClient = {
    async post(path, payload) {
      calls.push({ path, payload: payload as Record<string, unknown> });
      return { code: 0, msg: "操作成功", data: true } as never;
    },
  };

  await reportTencentHuolongDramaTaskSuccessApi({
    client,
    accountTaskId: 88,
    workerId: "test-worker",
    attemptCount: 2,
    platformDramaId: "album-123",
    resultJson: { activeUrl: "https://mp.v.qq.com/kairos/album/create" },
  });
  await reportTencentHuolongDramaTaskErrorApi({
    client,
    accountTaskId: 89,
    workerId: "test-worker",
    attemptCount: 2,
    failStage: "FILL_FORM",
    errorMessage: "题材类型填写失败",
  });
  await reportTencentHuolongDramaTaskErrorApi({
    client,
    accountTaskId: 90,
    workerId: "test-worker",
    attemptCount: 2,
    failStage: "OTHER",
    errorMessage: "Target page, context or browser has been closed",
  });

  assert.deepEqual(calls.map((call) => call.path), [
    "/dramaAiRpa/tencent/rpa/report",
    "/dramaAiRpa/tencent/rpa/report",
  ]);
  assert.equal(calls[0]?.payload.taskId, 88);
  assert.equal(calls[0]?.payload.success, true);
  assert.equal(calls[0]?.payload.workerId, "test-worker");
  assert.equal(calls[0]?.payload.attemptCount, 2);
  assert.equal(calls[0]?.payload.platformDramaId, "album-123");
  assert.equal("accountTaskId" in (calls[0]?.payload ?? {}), false);
  assert.equal("rpaStatus" in (calls[0]?.payload ?? {}), false);
  assert.equal(calls[1]?.payload.taskId, 89);
  assert.equal(calls[1]?.payload.success, false);
  assert.equal(calls[1]?.payload.failStage, "FILL_FORM");
  assert.equal(calls[1]?.payload.errorMessage, "题材类型填写失败");
});

test("reports an invalid claimed Tencent Huolong task and leaves the queue idle", async () => {
  const calls: Array<{ path: string; payload: Record<string, unknown> }> = [];
  const client: TencentHuolongHttpClient = {
    async post(path, payload) {
      calls.push({ path, payload: payload as Record<string, unknown> });
      if (path.endsWith("/accountTask/page")) {
        return {
          code: 0,
          msg: "操作成功",
          data: { data: [{
            id: 91,
            dramaId: 1466,
            accountId: "tencent-account-1",
            status: "READY",
            originalTitle: "字段无效任务",
          }] },
        } as never;
      }
      if (path.endsWith("/rpa/claim")) {
        return {
          code: 0,
          msg: "操作成功",
          data: {
            accountTaskId: 91,
            workerId: "test-worker",
            attemptCount: 2,
            accountId: "tencent-account-1",
            originalTitle: "字段无效任务",
            payloadJson: {
        payloadSchemaVersion: 4,
              name: "这是一个超过二十个汉字限制因而无法提交到火龙平台的无效剧名",
              summary: "这是一个包含无效标题字段的测试任务，用于验证领取后的错误回写。",
              episodeCount: 10,
              tencentHuolongPlaylet: { themeType: "都市" },
            },
          },
        } as never;
      }
      return { code: 0, msg: "操作成功", data: true } as never;
    },
  };

  const task = await claimNextTencentHuolongDramaTaskApi({
    client,
    runtimeOptions: { accountId: "tencent-account-1", workerId: "test-worker" },
  });

  assert.equal(task, null);
  const report = calls.find((call) => call.path.endsWith("/rpa/report"));
  assert.ok(report);
  assert.equal(report.payload.taskId, 91);
  assert.equal(report.payload.success, false);
  assert.equal(report.payload.failStage, "OTHER");
  assert.match(String(report.payload.errorMessage), /playlet\.title/u);
});


test("only the winning computer uploads; rejected claims skip to the next candidate", async () => {
  const fixture = createTencentHuolongTaskFixture();
  let owner: string | undefined;
  const reports: Record<string, unknown>[] = [];
  const client: TencentHuolongHttpClient = {
    async post(path, body) {
      const payload = body as Record<string, unknown>;
      if (path.endsWith("/page")) return { code: 0, data: { data: [1, 2].map(id => ({ id, accountId: fixture.accountId, status: "READY" })) } } as never;
      if (path.endsWith("/claim")) {
        if (payload.accountTaskId === 1 || owner) return { code: 409, msg: "任务已被领取" } as never;
        owner = String(payload.workerId);
        return { code: 0, data: { accountTaskId: 2, workerId: owner, attemptCount: 3,
          payloadJson: { payloadSchemaVersion: 4, tencentHuolongPlaylet: fixture.playlet } } } as never;
      }
      reports.push(payload);
      return { code: 0, data: true } as never;
    },
  };
  const tasks = await Promise.all(["computer-a", "computer-b"].map(workerId =>
    claimNextTencentHuolongDramaTaskApi({ client, runtimeOptions: { accountId: fixture.accountId, workerId } })));
  assert.equal(tasks.filter(Boolean).length, 1);
  const task = tasks.find(value => value !== null)!;
  assert.equal(task.workerId, owner);
  assert.equal(task.attemptCount, 3);
  await reportTencentHuolongDramaTaskSuccessApi({ client, ...task });
  assert.equal(reports[0]?.workerId, owner);
  assert.equal(reports[0]?.attemptCount, 3);
});

test("rejects missing, stale or malformed claim identities without reporting for another owner", async () => {
  const fixture = createTencentHuolongTaskFixture();
  for (const identity of [{}, { workerId: "other", attemptCount: 1 }, { workerId: "test-worker", attemptCount: 0 },
    { workerId: "test-worker", attemptCount: "1" }]) {
    let reported = false;
    const client: TencentHuolongHttpClient = {
      async post(path) {
        if (path.endsWith("/page")) return { code: 0, data: { data: [{ id: 88, accountId: fixture.accountId, status: "READY" }] } } as never;
        if (path.endsWith("/claim")) return { code: 0, data: { accountTaskId: 88, ...identity,
          payloadJson: { payloadSchemaVersion: 4, tencentHuolongPlaylet: fixture.playlet } } } as never;
        reported = true;
        return { code: 0 } as never;
      },
    };
    assert.equal(await claimNextTencentHuolongDramaTaskApi({ client, runtimeOptions: { accountId: fixture.accountId, workerId: "test-worker" } }), null);
    assert.equal(reported, false);
  }
});

test("old clients cannot claim or report without a worker identity", async () => {
  const client: TencentHuolongHttpClient = { async post() { throw new Error("must not call backend"); } };
  await assert.rejects(claimNextTencentHuolongDramaTaskApi({ client, runtimeOptions: { accountId: "account" } }));
  await assert.rejects(reportTencentHuolongDramaTaskSuccessApi({ client, accountTaskId: 1 } as never));
});


test("accepts complete task materials regardless of contract payload version", () => {
  const fixture = createTencentHuolongTaskFixture();
  for (const payloadSchemaVersion of [undefined, 3, 4]) {
    const task = normalizeClaimedTencentHuolongDramaTask({ claimed: {
      accountTaskId: fixture.accountTaskId, workerId: fixture.workerId, attemptCount: fixture.attemptCount,
      payloadJson: { payloadSchemaVersion, tencentHuolongPlaylet: fixture.playlet },
    } });
    assert.deepEqual(task.playlet.costAnalysisFiles, fixture.playlet.costAnalysisFiles);
    assert.deepEqual(task.playlet.copyrightProofFiles, fixture.playlet.copyrightProofFiles);
  }
});
