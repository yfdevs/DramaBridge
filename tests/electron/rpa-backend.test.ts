import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { RpaBackend, RpaBackendError, reportWithClaimRefresh, type RpaClaim, type RpaTask } from "../../electron/platforms/shared/rpa-backend";
import { TransferRunner, type TransferCheckpoint } from "../../electron/platforms/shared/transfer-runner";
import { PinduoduoBackend, type PublishCheckpoint } from "../../electron/platforms/pinduoduo-drama/backend";

const config = { baseUrl: "https://backend.test", username: "test", password: "test" };
const payload = { episodeCount: 81, baiduPanResourceLink: "https://pan.baidu.com/s/source?pwd=abcd", versions: ["版本一"] };
const identity = { accountTaskId: 7, workerId: "server-worker", attemptCount: 3 };
const account = { id: "account-1", name: "测试账号", creatorName: "测试主播", phone: "13800000000", enabled: true };
const ok = (data: unknown) => Response.json({ code: 0, msg: "成功", data });
function backend(handle: (path: string, body: any) => Response | Promise<Response>) {
  return new RpaBackend(config, (async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === "/user/login") return ok({ tokenName: "satoken", tokenValue: "test-token" });
    assert.equal((options?.headers as Record<string, string>).satoken, "test-token");
    return handle(path, options?.body ? JSON.parse(String(options.body)) : undefined);
  }) as typeof fetch);
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail("operation did not finish");
}

test("backend shares concurrent login and reads all pages", async () => {
  let logins = 0;
  const api = new RpaBackend(config, (async (url, options) => {
    if (String(url).endsWith("/user/login")) { logins++; return ok({ tokenName: "satoken", tokenValue: "test" }); }
    const body = JSON.parse(String(options?.body));
    return ok({ total: 2, data: [body.page] });
  }) as typeof fetch);
  assert.deepEqual(await Promise.all([api.all("/page"), api.all("/page")]), [[1, 2], [1, 2]]);
  assert.equal(logins, 1);
});

function applicationBinding(tasks: RpaTask[], persist = true) {
  const imported: ExcelJS.CellValue[][] = [];
  const api = new RpaBackend(config, (async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/user/login") return ok({ tokenValue: "test-token" });
    if (path.endsWith("/page")) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.pinduoduoAccountId, account.id);
      const data = tasks.filter(task => !body.rpaStatus || task.rpaStatus === body.rpaStatus);
      return ok({ total: data.length, data });
    }
    assert.ok(path.endsWith("/importExcel"), "binding must not claim or mark a submitted application as approved");
    assert.ok(init?.body instanceof FormData);
    const file = init.body.get("file") as File;
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(await file.arrayBuffer()));
    workbook.worksheets[0].eachRow((row, number) => {
      if (number === 1) return;
      const values = Array.from(row.values as ExcelJS.CellValue[]).slice(1);
      imported.push(values);
      assert.equal(values[2], account.name);
      const task = tasks.find(task => task.originalTitle === values[0])!;
      assert.ok(task);
      assert.equal(values[3], task.payloadJson.baiduPanResourceLink, "preserve full imported resources");
      if (persist) { task.platformApplyId = String(values[4]); task.rpaStatus = "READY"; }
    });
    return ok({ successCount: imported.length, failCount: 0 });
  }) as typeof fetch);
  const service = new PinduoduoBackend(api, { load: () => ({}), save: () => {} });
  return { store: service.forAccount(account), imported };
}

test("submitted applications bind pending imported tasks even after a topic was created, preserving task IDs and full resources", async () => {
  const tasks: RpaTask[] = [7, 8].map(id => ({ id, pinduoduoAccountId: account.id, originalTitle: `导入剧${id}`,
    episodeCount: 81, rpaStatus: "PENDING", payloadJson: payload }));
  const { store, imported } = applicationBinding(tasks);
  assert.deepEqual(await store.findProcessableRecords(), []);
  await store.syncSubmittedApplyIds!([
    { id: 123, title: "导入剧7", episodeCount: 81, status: 2, topicCreateStatus: 1 },
    { id: 124, title: "导入剧8", episodeCount: 81, status: 2, topicCreateStatus: 0 },
    { id: 999, title: "无后台任务的剧", episodeCount: 81, status: 2 },
  ]);
  assert.deepEqual(imported.map(row => row[4]), ["123", "124"]);
  assert.deepEqual((await store.findProcessableRecords()).map(row => [row.accountTaskId, row.platformApplyId]), [[7, 123], [8, 124]]);
  await store.syncSubmittedApplyIds!([{ id: 123, title: "导入剧7", episodeCount: 81 }]);
  assert.equal(imported.length, 2, "already-bound tasks must not be imported repeatedly");
});

test("application backfill refuses ambiguous names, mismatched episodes and IDs already bound to another task", async () => {
  const tasks: RpaTask[] = [7, 8, 9, 10].map(id => ({ id, pinduoduoAccountId: account.id, originalTitle: `导入剧${id}`,
    episodeCount: 81, rpaStatus: "PENDING", payloadJson: payload, ...(id === 10 ? { platformApplyId: "125" } : {}) }));
  const { store, imported } = applicationBinding(tasks);
  await assert.rejects(store.syncSubmittedApplyIds!([
    { id: 123, title: "导入剧7", episodeCount: 81 }, { id: 124, title: "导入剧7", episodeCount: 81 },
    { id: 126, title: "导入剧8", episodeCount: 80 }, { id: 125, title: "导入剧9", episodeCount: 81 },
    { id: 127, title: "导入剧10", episodeCount: 81 },
  ]), /同名.*集数不匹配/s);
  assert.equal(imported.length, 0);
  assert.equal(tasks[3].platformApplyId, "125", "user-provided IDs must be preserved");
});

test("application backfill verifies persistence on the original task rather than trusting a successful import response", async () => {
  const tasks: RpaTask[] = [{ id: 7, pinduoduoAccountId: account.id, originalTitle: "导入剧7", episodeCount: 81, rpaStatus: "PENDING", payloadJson: payload }];
  const { store } = applicationBinding(tasks, false);
  await assert.rejects(store.syncSubmittedApplyIds!([{ id: 123, title: "导入剧7", episodeCount: 81 }]), /尚未保存到原任务/);
  assert.deepEqual(await store.findProcessableRecords(), []);
});

test("transfer terminal callback failure survives restart without another transfer", async () => {
  let saved: TransferCheckpoint | undefined, transfers = 0, allowReport = false;
  const reports: any[] = [];
  const api = backend((path, body) => {
    if (path.endsWith("/page")) return ok({ total: 1, data: [{ id: 7 }] });
    if (path.endsWith("/claim")) return ok({ ...identity, platform: "wechat-drama", originalTitle: "测试剧", payloadJson: payload });
    reports.push(body);
    return allowReport ? ok(true) : Response.json({ code: -1, msg: "暂时无法回报" });
  });
  const options = { backend: api, platform: "wechat-drama", pollSeconds: 60, changed() {},
    journal: { load: () => saved, save: (value?: TransferCheckpoint) => { saved = value; } },
    transfer: async () => { transfers++; return { path: "/result", shareUrl: "https://pan.baidu.com/s/result?pwd=abcd" }; } };
  const first = new TransferRunner(options); first.start(); await until(() => first.status().phase === "error"); await first.stop();
  assert.equal(saved?.report?.rpaStatus, "SUCCESS"); assert.equal(transfers, 1);
  allowReport = true;
  // Stop after the recovered callback, before another claim can be made.
  let stopRequested = false;
  const second = new TransferRunner({ ...options, changed() { if (second.status().completed && !stopRequested) { stopRequested = true; void second.stop(); } } });
  second.start(); await until(() => !saved); await second.stop();
  assert.equal(transfers, 1);
  assert.equal(reports[1].workerId, identity.workerId);
  assert.equal(reports[1].attemptCount, 3);
  assert.equal(reports[1].resultJson.processedEpisodeCount, 49);
});

test("Kuaishou reports the original and every alias and recovers old bundle callbacks without transferring again", async () => {
  for (const recovery of [false, true, "missing-cover"] as const) {
    const versions = ["别名一", "别名二", "别名三", "别名四"];
    const shareUrl = "https://pan.baidu.com/s/bundle?pwd=abcd";
    let saved: TransferCheckpoint | undefined = recovery ? { baseUrl: config.baseUrl, identity,
      report: { rpaStatus: "SUCCESS", resultJson: { shareUrl, extractionCode: "abcd", processedEpisodeCount: 49,
        ...(recovery === "missing-cover" ? { versionResults: ["原剧名", ...versions].map((name, versionNo) => ({ name, versionNo, shareUrl })) } : {}),
      } } } : undefined;
    let transfers = 0;
    const reports: any[] = [];
    const api = backend((path, body) => {
      if (path.endsWith("/page")) return ok({ total: recovery && body.rpaStatus === "READY" ? 0 : 1,
        data: recovery && body.rpaStatus === "READY" ? [] : [{ id: 7, ...identity, originalTitle: "原剧名", rpaStatus: "RUNNING", payloadJson: { ...payload, versions } }] });
      if (path.endsWith("/claim")) return ok({ ...identity, platform: "kuaishou-drama", originalTitle: "原剧名", payloadJson: { ...payload, versions, versionSchemaVersion: 2 },
        executionVersions: ["原剧名", ...versions].map((name, versionNo) => ({ name, versionNo })) });
      reports.push(body);
      return ok(true);
    });
    const runner = new TransferRunner({ backend: api, platform: "kuaishou-drama", pollSeconds: 60, changed() {},
      journal: { load: () => saved, save: value => { saved = value; } },
      recoverVersionCovers: async task => {
        assert.equal(task.originalTitle, "原剧名");
        assert.deepEqual(task.versions, versions);
        return [task.originalTitle, ...task.versions].map((name, index) => ({ name, coverUrl: `https://pan.baidu.com/s/cover${index}` }));
      },
      transfer: async () => { transfers++; return { path: "/bundle", shareUrl,
        versionCovers: ["原剧名", ...versions].map((name, index) => ({ name, coverUrl: `https://pan.baidu.com/s/cover${index}` })) }; } });
    runner.start(); await until(() => runner.status().phase === "waiting"); await runner.stop();
    assert.equal(transfers, recovery ? 0 : 1);
    assert.equal(saved, undefined);
    assert.deepEqual(reports.at(-1).resultJson.versionResults, ["原剧名", ...versions].map((name, versionNo) => ({
      versionNo, name, coverUrl: `https://pan.baidu.com/s/cover${versionNo}`, shareUrl, extractionCode: "abcd", processedEpisodeCount: 49,
    })));
    assert.equal(reports.at(-1).rpaStatus, "SUCCESS");
  }
});

test("failed Kuaishou cover recovery retains the successful bundle checkpoint and never reports fabricated success", async () => {
  let saved: TransferCheckpoint | undefined = { baseUrl: config.baseUrl, identity,
    report: { rpaStatus: "SUCCESS", resultJson: { shareUrl: "https://pan.baidu.com/s/bundle", versionResults: [{ name: "原名", versionNo: 0 }] } } };
  const api = backend(path => {
    assert.equal(path, "/dramaAiRpa/transfer/task/page");
    return ok({ total: 1, data: [{ id: 7, ...identity, rpaStatus: "RUNNING", originalTitle: "原名", payloadJson: payload }] });
  });
  const runner = new TransferRunner({ backend: api, platform: "kuaishou-drama", pollSeconds: 60, changed() {},
    journal: { load: () => saved, save: value => { saved = value; } },
    recoverVersionCovers: async () => { throw new Error("本地封面丢失"); },
    transfer: async () => { assert.fail("recovery must never rerun AI or videos"); } });
  runner.start(); await until(() => runner.status().phase === "error"); await runner.stop();
  assert.equal(saved?.report?.rpaStatus, "SUCCESS");
  assert.equal(runner.status().error, "本地封面丢失");
});

function publishing(handle?: (path: string, body: any) => Response | undefined) {
  let journal: Record<string, PublishCheckpoint> = {};
  const calls: Array<{ path: string; body: any }> = [];
  const api = backend((path, body) => {
    calls.push({ path, body });
    const override = handle?.(path, body); if (override) return override;
    if (path.endsWith("/list")) return ok([account]);
    if (path.endsWith("/page")) return ok({ total: 1, data: [{ id: 7, platformApplyId: "123", pinduoduoAccountId: account.id, originalTitle: "测试剧", episodeCount: 81, rpaStatus: "READY", payloadJson: payload }] });
    if (path.endsWith("/claim")) return ok({ ...identity, pinduoduoAccountId: account.id, platformApplyId: "123", originalTitle: "测试剧", payloadJson: payload, resultJson: { totalBatchCount: 2, uploadedBatchCount: 0, pendingPublishBatch: null } } satisfies RpaClaim);
    return ok(true);
  });
  const service = new PinduoduoBackend(api, { load: () => structuredClone(journal), save: value => { journal = structuredClone(value); } });
  return { service, store: service.forAccount(account), calls, journal: () => journal };
}

test("publish checkpoints require claim, preserve identity and explicitly clear pending batch", async () => {
  const { store, calls } = publishing();
  await assert.rejects(store.prepareUploadBatches(7, 2, "manifest"), /尚未成功领取/);
  assert.equal(await store.resolveResource(7), payload.baiduPanResourceLink);
  await store.prepareUploadBatches(7, 2, "manifest");
  await store.markPublishing(7, 1);
  await store.markUploadBatchPublished(7, 1);
  await assert.rejects(store.markUploaded(7), /尚未确认/);
  await assert.rejects(store.prepareUploadBatches(7, 2, "changed"), /已变化/);
  await store.markPublishing(7, 2); await store.markUploadBatchPublished(7, 2); await store.markUploaded(7);
  const progress = calls.filter(call => call.path.endsWith("/progress"));
  assert.equal(progress[1].body.resultJson.pendingPublishBatch, 1);
  assert.equal(progress[2].body.resultJson.pendingPublishBatch, null);
  assert.deepEqual(calls.at(-1)?.body, { ...identity, rpaStatus: "SUCCESS", resultJson: { totalBatchCount: 2, uploadedBatchCount: 2, pendingPublishBatch: null, manifest: "manifest", stage: "PUBLISH" } });
});

test("a legacy checkpoint upgrades only after platform proof and keeps its confirmed first batch", async () => {
  const oldManifest = "a".repeat(64), manifest = "sha256-content-v2:" + "b".repeat(64);
  const { store, calls } = publishing(path => path.endsWith("/claim") ? ok({ ...identity, pinduoduoAccountId: account.id, platformApplyId: "123", originalTitle: "测试剧", payloadJson: payload,
    resultJson: { manifest: oldManifest, totalBatchCount: 2, uploadedBatchCount: 1, pendingPublishBatch: null } }) : undefined);
  await store.resolveResource(7);
  await assert.rejects(store.prepareUploadBatches(7, 2, manifest, { legacyManifest: "c".repeat(64), batchSize: 50, verifyLegacy: async () => { throw new Error("平台实际只有49集"); } }), /49集/);
  assert.equal(calls.filter(call => call.path.endsWith("/progress")).length, 0);
  const resumed = await store.prepareUploadBatches(7, 2, manifest, { legacyManifest: "c".repeat(64), batchSize: 50,
    verifyLegacy: async () => ({ topicId: "923202090295", videoIds: Array.from({length:50},(_,i)=>String(7000000000000000000n+BigInt(i))), checkedAt: new Date().toISOString() }) });
  assert.equal(resumed, 1);
  const progress = calls.filter(call => call.path.endsWith("/progress")).at(-1)!;
  assert.equal(progress.body.resultJson.uploadedBatchCount, 1);
  assert.equal(progress.body.resultJson.manifest, manifest);
  assert.equal(progress.body.resultJson.manifestUpgrade.previousManifest, oldManifest);
  assert.equal(progress.body.workerId, identity.workerId);
  await store.markPublishing(7, 2);await store.markUploadBatchPublished(7, 2);await store.markUploaded(7);
  assert.equal(calls.at(-1)?.body.resultJson.uploadedBatchCount, 2);
  assert.equal(calls.at(-1)?.body.resultJson.pendingPublishBatch, null);
});

test("publishing supplements synced pending tasks with Feishu full links through the supported Excel API before claiming", async () => {
  let journal: Record<string, PublishCheckpoint> = {}, imported = false, imports = 0;
  const fullLink = "https://pan.baidu.com/s/full?pwd=1234 提取码: 1234";
  const api = new RpaBackend(config, (async (url, init) => {
    const endpoint = new URL(String(url)).pathname;
    if (endpoint === "/user/login") return ok({ tokenValue: "token" });
    if (endpoint.endsWith("/importExcel")) {
      imports++;
      assert.ok(init?.body instanceof FormData);
      const file = init.body.get("file") as File;
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(Buffer.from(await file.arrayBuffer()));
      assert.deepEqual(Array.from(workbook.worksheets[0].getRow(2).values as ExcelJS.CellValue[]).slice(1), ["测试剧", 81, account.name, fullLink, "123"]);
      imported = true;
      return ok({ successCount: 1, failCount: 0 });
    }
    if (endpoint.endsWith("/list")) return ok([account]);
    if (endpoint.endsWith("/page")) return ok({ total: 1, data: [{ id: 7, platformApplyId: "123", originalTitle: "测试剧", episodeCount: 81,
      rpaStatus: imported ? "READY" : "PENDING", payloadJson: { ...payload, baiduPanResourceLink: imported ? fullLink : "" } }] });
    if (endpoint.endsWith("/claim")) {
      assert.ok(imported);
      return ok({ ...identity, pinduoduoAccountId: account.id, platformApplyId: "123", originalTitle: "测试剧", payloadJson: { ...payload, baiduPanResourceLink: fullLink } });
    }
    return ok(true);
  }) as typeof fetch);
  const service = new PinduoduoBackend(api, { load: () => structuredClone(journal), save: value => { journal = structuredClone(value); } },
    { resolve: async () => ({ shareText: fullLink }) });
  const store = service.forAccount(account);
  await service.repairResources();
  assert.equal(imports, 1, "tasks already in the backend must be repairable without syncing or recreating them");
  await store.upsertFromApprovedList([{ id: 123, title: "测试剧", episodeCount: 81 }]);
  assert.equal(await store.resolveResource(7), fullLink);
  assert.equal(imports, 1, "unchanged source links must not be imported again");
});

test("uncertain publish becomes CONFIRM_REQUIRED and recovery does not claim again", async () => {
  const { store, calls } = publishing();
  await store.resolveResource(7); await store.prepareUploadBatches(7, 2, "manifest"); await store.markPublishing(7, 1);
  await store.recoverInterruptedRecords();
  assert.equal(calls.at(-1)?.body.rpaStatus, "CONFIRM_REQUIRED");
  assert.equal(calls.at(-1)?.body.resultJson.pendingPublishBatch, 1);
  assert.equal(calls.filter(call => call.path.endsWith("/claim")).length, 1);
});

test("failed success callback is retried as success even when execution catch reports failure", async () => {
  let failSuccess = true;
  const { store, calls, journal } = publishing(path => path.endsWith("/successCallback") && failSuccess ? Response.json({ code: -1, msg: "断网" }) : undefined);
  await store.resolveResource(7); await store.prepareUploadBatches(7, 1, "manifest"); await store.markPublishing(7, 1); await store.markUploadBatchPublished(7, 1);
  await assert.rejects(store.markUploaded(7), /断网/);
  assert.equal(Object.values(journal())[0].terminal, true);
  failSuccess = false; await store.markFailed(7, "PUBLISH", "callback failed");
  assert.equal(calls.filter(call => call.path.endsWith("/failCallback")).length, 0);
  assert.equal(calls.filter(call => call.path.endsWith("/successCallback")).length, 2);
  assert.deepEqual(journal(), {});
});

test("imported tasks without application IDs keep separate claims, topic IDs and publication checkpoints", async () => {
  let journal: Record<string, PublishCheckpoint> = {};
  const calls: Array<{ path: string; body: any }> = [];
  const tasks = [7, 8].map(id => ({ id, pinduoduoAccountId: account.id, originalTitle: `导入剧${id}`,
    episodeCount: 81, rpaStatus: "READY", platformApplyId: undefined, payloadJson: payload }));
  const api = backend((path, body) => {
    calls.push({ path, body });
    if (path.endsWith("/list")) return ok([account]);
    if (path.endsWith("/page")) return ok({ total: tasks.length, data: tasks });
    if (path.endsWith("/claim")) return ok({ ...identity, accountTaskId: body.accountTaskId,
      pinduoduoAccountId: account.id, originalTitle: `导入剧${body.accountTaskId}`, payloadJson: payload });
    return ok(true);
  });
  const service = new PinduoduoBackend(api, { load: () => structuredClone(journal), save: value => { journal = structuredClone(value); } },
    { read: async () => { throw new Error("后台导入任务不需要抓取素材表"); }, resolve: async () => { throw new Error("不能覆盖导入链接"); } });
  const store = service.forAccount(account);
  await service.repairResources();
  const records = await store.findProcessableRecords();
  assert.deepEqual(records.map(row => [row.accountTaskId, row.platformApplyId]), [[7, undefined], [8, undefined]]);
  for (const id of [7, 8]) {
    assert.equal(await store.resolveResource(id), payload.baiduPanResourceLink);
    await store.markDramaCreated!(id, `92305796269${id}`);
    await store.prepareUploadBatches(id, 1, `manifest-${id}`);
    await store.markPublishing(id, 1);
    await store.markUploadBatchPublished(id, 1);
  }
  assert.equal(Object.keys(journal).length, 2);
  for (const id of [7, 8]) await store.markUploaded(id);
  const success = calls.filter(call => call.path.endsWith("/successCallback"));
  assert.deepEqual(success.map(call => [call.body.accountTaskId, call.body.resultJson.topicId, call.body.resultJson.manifest]),
    [[7, "923057962697", "manifest-7"], [8, "923057962698", "manifest-8"]]);
  assert.equal(calls.filter(call => call.path.endsWith("/importExcel")).length, 0);
});

test("legacy application-ID journals migrate without losing pending publication or reporting for another task", async () => {
  const key = `${config.baseUrl}/${account.id}/123`;
  let journal: Record<string, PublishCheckpoint> = { [key]: { claim: { ...identity, platformApplyId: "123", pinduoduoAccountId: account.id,
    originalTitle: "旧剧", payloadJson: payload }, result: { totalBatchCount: 2, uploadedBatchCount: 1, pendingPublishBatch: 2 } } };
  const calls: Array<{ path: string; body: any }> = [];
  const api = backend((path, body) => { calls.push({ path, body }); return ok(true); });
  const service = new PinduoduoBackend(api, { load: () => structuredClone(journal), save: value => { journal = structuredClone(value); } });
  await service.forAccount(account).recoverInterruptedRecords();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.accountTaskId, 7);
  assert.equal(calls[0].body.rpaStatus, "CONFIRM_REQUIRED");
  assert.equal(calls[0].body.resultJson.uploadedBatchCount, 1);
  assert.equal(calls[0].body.resultJson.pendingPublishBatch, 2);
  assert.deepEqual(journal, {});
});

test("an imported task can be retried and publication-confirmed by backend task ID alone", async () => {
  const calls: Array<{ path: string; body: any }> = [];
  let status = "FAILED";
  const api = backend((path, body) => {
    calls.push({ path, body });
    if (path.endsWith("/list")) return ok([account]);
    if (path.endsWith("/page")) return ok({ total: 2, data: [7, 8].map(id => ({ id, pinduoduoAccountId: account.id,
      originalTitle: "导入剧", rpaStatus: status, payloadJson: payload, resultJson: { pendingPublishBatch: 1 } })) });
    if (path.endsWith("/updateStatus")) return ok([{ success: true }]);
    return ok(true);
  });
  const service = new PinduoduoBackend(api, { load: () => ({}), save: () => {} });
  assert.equal(await service.resetFailed(account.name, undefined, 7), 1);
  assert.deepEqual(calls.at(-1)!.body.ids, [7]);
  status = "CONFIRM_REQUIRED";
  await service.confirmPublication(account.name, undefined, false, 8);
  assert.equal(calls.at(-1)!.body.accountTaskId, 8);
});

for (const httpStatus of [200, 401]) {
  test(`backend reauthenticates and replays an explicitly rejected ${httpStatus} request once`, async () => {
    let logins = 0, requests = 0;
    const api = new RpaBackend(config, (async (url, init) => {
      if (String(url).endsWith("/user/login")) return ok({ tokenValue: `token-${++logins}` });
      requests++;
      if (requests === 1) return Response.json({ code: 401, msg: "登录过期" }, { status: httpStatus });
      assert.equal((init?.headers as Record<string, string> | undefined)?.satoken, "token-2");
      assert.deepEqual(JSON.parse(String(init?.body)), identity);
      return ok(true);
    }) as typeof fetch);
    assert.equal(await api.request("/callback", identity), true);
    assert.equal(logins, 2);
    assert.equal(requests, 2);
  });
}

test("concurrent expirations share reauthentication and a late old rejection keeps the fresh token", async () => {
  let logins = 0, oldRequests = 0;
  let releaseLate!: () => void;
  const late = new Promise<void>(resolve => { releaseLate = resolve; });
  const api = new RpaBackend(config, (async (url, init) => {
    if (String(url).endsWith("/user/login")) return ok({ tokenValue: `token-${++logins}` });
    if ((init?.headers as Record<string, string> | undefined)?.satoken === "token-1") {
      if (++oldRequests === 1) await late;
      return Response.json({ code: 401, msg: "登录过期" });
    }
    releaseLate();
    return ok(true);
  }) as typeof fetch);
  assert.deepEqual(await Promise.all([api.request("/a"), api.request("/b"), api.request("/c")]), [true, true, true]);
  await api.request("/d");
  assert.equal(logins, 2);
});

test("authentication retry is bounded, while business and transport failures are never replayed", async () => {
  for (const failure of ["auth", "claim", "network"] as const) {
    let logins = 0, requests = 0;
    const api = new RpaBackend(config, (async url => {
      if (String(url).endsWith("/user/login")) return ok({ tokenValue: `token-${++logins}` });
      requests++;
      if (failure === "network") throw new Error("network disconnected");
      return Response.json({ code: failure === "auth" ? 401 : -1,
        msg: failure === "auth" ? "登录过期" : "领取身份已失效，请勿回报旧轮次结果" });
    }) as typeof fetch);
    await assert.rejects(api.request("/callback", identity), error => failure === "claim"
      ? error instanceof RpaBackendError && error.claimExpired : error instanceof Error);
    assert.equal(requests, failure === "auth" ? 2 : 1);
    assert.equal(logins, failure === "auth" ? 2 : 1);
  }
});

test("a stale transfer checkpoint refreshes tasks and does not block the ready queue", async () => {
  let saved: TransferCheckpoint | undefined = { baseUrl: config.baseUrl, identity,
    report: { rpaStatus: "SUCCESS", resultJson: { shareUrl: "https://pan.baidu.com/s/old" } } };
  let reports = 0, refreshed = false, checkedQueue = false;
  const api = backend((path, body) => {
    if (path.endsWith("/report")) {
      reports++;
      return Response.json({ code: -1, msg: "领取身份已失效，请勿回报旧轮次结果" });
    }
    assert.equal(path, "/dramaAiRpa/transfer/task/page");
    assert.equal(body.platform, "wechat-drama");
    if (body.rpaStatus === "READY") { checkedQueue = true; return ok({ total: 0, data: [] }); }
    refreshed = true;
    return ok({ total: 1, data: [{ id: 7, rpaStatus: "RUNNING", workerId: "new-worker", attemptCount: 4 }] });
  });
  const runner = new TransferRunner({ backend: api, platform: "wechat-drama", pollSeconds: 60, changed() {},
    journal: { load: () => saved, save: value => { saved = value; } },
    transfer: async () => { assert.fail("an expired execution must never transfer again"); } });
  runner.start(); await until(() => runner.status().phase === "waiting"); await runner.stop();
  assert.ok(refreshed && checkedQueue);
  assert.equal(saved, undefined);
  assert.equal(reports, 1);
  assert.equal(runner.status().error, undefined);
  assert.equal(runner.status().completed, 0);
});

test("a matching execution retries after readback, and an already saved terminal result is reconciled", async () => {
  for (const status of ["RUNNING", "SUCCESS", "READY"] as const) {
    let reports = 0;
    const api = backend(path => {
      if (path.endsWith("/report")) {
        reports++;
        return reports === 1 ? Response.json({ code: -1, msg: "领取身份已失效，请勿回报旧轮次结果" }) : ok(true);
      }
      return ok({ total: 1, data: [{ id: 7, rpaStatus: status, workerId: identity.workerId, attemptCount: identity.attemptCount }] });
    });
    const result = await reportWithClaimRefresh(api, "/dramaAiRpa/transfer/rpa/report", { ...identity, rpaStatus: "SUCCESS" },
      identity, "/dramaAiRpa/transfer/task/page", { platform: "wechat-drama" });
    assert.equal(result, status === "READY" ? "obsolete" : "reported");
    assert.equal(reports, status === "RUNNING" ? 2 : 1);
  }
});

test("failed task refresh retains the checkpoint instead of discarding an unacknowledged result", async () => {
  let saved: TransferCheckpoint | undefined = { baseUrl: config.baseUrl, identity, report: { rpaStatus: "SUCCESS" } };
  const api = backend(path => path.endsWith("/report")
    ? Response.json({ code: -1, msg: "领取身份已失效，请勿回报旧轮次结果" })
    : Response.json({ code: -1, msg: "状态查询暂时失败" }));
  const runner = new TransferRunner({ backend: api, platform: "wechat-drama", pollSeconds: 60, changed() {},
    journal: { load: () => saved, save: value => { saved = value; } },
    transfer: async () => { assert.fail("must not execute before checkpoint recovery"); } });
  runner.start(); await until(() => runner.status().phase === "error"); await runner.stop();
  assert.ok(saved);
});

for (const failure of [
  '保存分享到网盘失败：已自动重试5次；最后请求错误=百度网盘接口 HTTP 404：/share/transfer；method=POST；目标=/成片60%/剧-第6集.mp4',
  '[BAIDU_TRANSFER_UNAVAILABLE] 百度网盘转存接口 /share/transfer 返回 HTTP 404，回查仍缺少：/成片60%/剧-第6集.mp4',
]) test('WeChat reports Baidu transfer outage and defers the next claim: ' + failure.slice(0, 10), async () => {
  let saved: TransferCheckpoint | undefined;
  let claims = 0;
  const reports: any[] = [];
  const api = backend((path, body) => {
    if (path.endsWith('/page')) return ok({ total: 2, data: [{ id: 7 }, { id: 8 }] });
    if (path.endsWith('/claim')) {
      claims++;
      return ok({ ...identity, platform: 'wechat-drama', originalTitle: '测试剧', payloadJson: payload });
    }
    reports.push(body);
    return ok(true);
  });
  const runner = new TransferRunner({ backend: api, platform: 'wechat-drama', pollSeconds: 30, changed() {},
    journal: { load: () => saved, save: value => { saved = value; } },
    transfer: async () => { throw new Error(failure); } });
  try {
    runner.start();
    await until(() => !!runner.status().nextReadAt);
    assert.equal(claims, 1);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].rpaStatus, 'FAILED');
    assert.match(reports[0].errorMessage, /百度网盘转存接口.*HTTP 404.*第6集/);
    assert.doesNotMatch(reports[0].errorMessage, /模型/);
    assert.ok(Date.parse(runner.status().nextReadAt!) - Date.now() > 14 * 60_000);
  } finally { await runner.stop(); }
});
