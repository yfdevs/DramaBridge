import assert from "node:assert/strict";
import test from "node:test";
import { auditCounts, auditReport } from "../../electron/platforms/pinduoduo-drama/audit-report";
import { coverIssues, repairDiagnosis } from "../../electron/platforms/pinduoduo-drama/repair-diagnosis";
import { readAuditCatalog } from "../../packages/pinduoduo-drama-automation/src/repair/audit-catalog";
import type { Page } from "playwright";

const owner = { accountKey: "a".repeat(64), name: "账号", creatorName: "达人" };
const uid = "5809269524";
const entry = { accountKey: owner.accountKey, uid, topic: "100", title: "同名",
  rebuild: { phase: "done", newTopic: "200" }, episodes: [{ stage: "rebuilt" }] };
const rows = [1, 2, 0, 3, 17].map((auditStatus, i) =>
  ({ title: "同名", topic: String(200 + i), count: 30, auditStatus }));

test("counts use native codes, exclude open decisions and never report zero percent without decisions", () => {
  assert.deepEqual(auditCounts(rows), { passed: 1, failed: 1, reviewing: 1, unfinished: 1, unknown: 1,
    total: 5, decided: 2, decidedPassPercent: 50, allPassPercent: 20 });
  assert.equal(auditCounts(rows.slice(2)).decidedPassPercent, null);
  assert.equal(auditCounts([]).allPassPercent, null);
});

test("only queries completed repairs by latest ID and separates missing, pending and inaccessible records", async () => {
  const report = await auditReport(async input => {
    if (input.action === "history") return { rows: [entry, entry,
      { ...entry, topic: "999", rebuild: undefined },
      { ...entry, topic: "300", rebuild: { phase: "publishing", newTopic: "301" } },
      { ...entry, topic: "301", rebuild: undefined, episodes: [{ stage: "pending_upload" }] },
      { ...entry, accountKey: "missing", uid: "22" }] };
    assert.equal(input.action, "audit_catalog");
    if (input.accountKey === "missing") throw Error("请登录");
    assert.deepEqual(input.topics, ["200", "999"]);
    return { rows, uid, pages: 1, checkedAt: "2026-12-23" };
  }, { auditStatus: 2 });
  assert.equal(report.complete, false);
  assert.equal(report.errors.length, 1);
  assert.equal(report.completedCount, 3);
  assert.deepEqual(report.inProgress.map(r => r.topic), ["301"]);
  assert.equal(report.summary.total, 1);
  assert.equal(report.summary.passed, 1);
  assert.deepEqual(report.missing.map(r => r.topic), ["999"]);
  assert.deepEqual(report.rows, []);
  assert.equal(report.summary.decidedPassPercent, 100);
});

test("a new pending cut supersedes an old successful rebuild and needs no browser", async () => {
  const report = await auditReport(async input => {
    assert.equal(input.action, "history");
    return { rows: [entry, { ...entry, topic: "200", rebuild: undefined, episodes: [{ stage: "ready" }] }] };
  }, {});
  assert.equal(report.completedCount, 0);
  assert.equal(report.inProgress.length, 1);
  assert.equal(report.summary.decidedPassPercent, null);
});

test("the browser stops on the last requested repair and excludes unrelated titles", async () => {
  const page = (ids: string[], total = 2) => ({ evaluate: async (_: unknown, req: { body: { page_context: string | null; anchor_uid: string } }) => {
    assert.equal(req.body.anchor_uid, uid);
    const i = req.body.page_context ? 1 : 0;
    return { body: { success: true, result: { total_count: total, has_more: i === 0, topic_list: [
      { topic_id: ids[i], plan_count: 1, status: i + 1, title: "测试", page_context: "p2" },
    ] } } };
  } }) as unknown as Page;
  const first = await readAuditCatalog(page(["1", "2"]), uid, ["1"]);
  assert.equal(first.pages, 1);
  const result = await readAuditCatalog(page(["1", "2"]), uid, ["1", "2"]);
  assert.deepEqual(result.rows.map(r => r.auditStatus), [1, 2]);
  await assert.rejects(readAuditCatalog(page(["1", "1"]), uid, ["2"]), /重复/);
  await assert.rejects(readAuditCatalog(page(["1", "2"], 3), uid, ["3"]), /未取全/);
});

test("a title refusal remains visible without suggesting another cover save, even for completed videos", () => {
  const rejection = "短剧名称不符合要求，请修改名字后重新提报";
  const rows = [{ ...entry, batch: {}, coverNote: "剧名需修改：" + rejection,
    coverIssue: "标题与封面无关", coverRepair: {stage:"title_rejected", rejection} }] as unknown as Parameters<typeof repairDiagnosis>[0];
  const issue = coverIssues(rows, {}).rows[0]!;
  assert.equal(issue.nextTool, null);
  assert.equal(issue.reason, rejection);
  const diagnosis = repairDiagnosis(rows, {}).rows[0]!;
  assert.match(diagnosis.reason, /剧名需修改/);
  assert.equal(diagnosis.automatic, false);
  assert.equal(diagnosis.nextTool, null);
});

test("diagnosis protects changed versions and distinguishes restart from a new rebuild", () => {
  const rows = [
    { ...entry, rebuild: undefined, episodes: [{ stage: "approved", versionConflict: "new" }] },
    { ...entry, rebuild: { phase: "creating" }, episodes: [{ stage: "upload_failed" }] },
    { ...entry, auditStatus: 2, rebuild: undefined, episodes: [{ stage: "pending_upload", sha: "v" }] },
    entry,
  ].map(row => ({ ...row, batch: {} })) as Parameters<typeof repairDiagnosis>[0];
  assert.deepEqual(repairDiagnosis(rows, {}).rows.map(d => d.nextTool),
    ["pdd_prepare_drama", "pdd_recover_repair_task", "pdd_queue_rebuild"]);
});
