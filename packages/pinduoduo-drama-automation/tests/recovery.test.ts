import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile, copyFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Page } from "playwright";
import { confirmedReplacement, recoverRepairTask } from "../src/repair/recovery.js";
import { appendEntries, episodeRecords, processRepairQueue, type Entry } from "../src/repair/episode-journal.js";
import { saveRebuild, readRebuild } from "../src/repair/rebuild-log.js";
import type { CatalogDrama } from "../src/repair/rebuild.js";
import { digest, episodeFileName } from "../src/repair/episode-media.js";
import { readNamedTopic } from "../src/repair/episode-api.js";

const accountKey = "a".repeat(64), uid = "123", topic = "555", title = "恢复测试";
const row: Entry = { feedId: "11", position: 1, title, order: ["11", "12"], count: 2,
  stage: "replacing", newId: "21", time: 1, sha: "b".repeat(64) };
function detail(order = ["21", "12"]) {
  return { topic_id: topic, topic_title: title, status: 1, feeds_count: 2, order,
    feed_list: order.map((feed_id, i) => ({ feed_id, desc: `${title}-第${i + 1}集`, status: 1, publish_time: 1 })) };
}
test("lost edit receipt confirms the entire intended order, including unaffected episodes", () => {
  const records = new Map([[row.feedId, row]]);
  assert.equal(confirmedReplacement(detail(), records), true);
  assert.equal(confirmedReplacement(detail(["21", "99"]), records), false);
  assert.equal(confirmedReplacement(detail(["12", "21"]), records), false);
  assert.equal(confirmedReplacement(detail(["11", "12"]), records), false);
  assert.equal(confirmedReplacement({ ...detail(), topic_title: "另一部" }, records), false);
  assert.equal(confirmedReplacement(detail(), new Map([[row.feedId, { ...row, unbound: true }]])), false);
  assert.equal(confirmedReplacement(detail(), new Map([[row.feedId, { ...row, replacementTargetOrder: ["21", "99"] }]])), false);
});

async function fixture(t: test.TestContext, entry = row) {
  const root = await mkdtemp(join(tmpdir(), "pdd-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, accountKey, uid, topic), journal = join(dir, "history.jsonl");
  await mkdir(dir, { recursive: true });
  await appendEntries(journal, [entry]);
  let reads = 0;
  const page = { evaluate: async (_: unknown, request: { endpoint: string }) => {
    reads++;
    assert.equal(request.endpoint, "/mms/gaia/topic/query/detail");
    return { body: { success: true, result: detail() } };
  } } as unknown as Page;
  const args = { page, root, accountKey, uid, topic, verify: async () => {},
    readLive: async () => { throw Error("unexpected old-topic lookup"); },
    identifyBlanks: async () => { throw Error("unexpected download"); } };
  return { root, dir, journal, args, reads: () => reads };
}
test("recovery finishes an already-applied replacement without making a write request", async t => {
  const f = await fixture(t);
  assert.equal((await recoverRepairTask(f.args)).state, "confirmed");
  assert.equal(f.reads(), 1);
  const saved = (await episodeRecords(f.journal)).get(row.feedId)!;
  assert.equal(saved.stage, "replaced");
  assert.equal(saved.newId, row.newId);
  assert.equal(saved.sha, row.sha);
});
test("recovery requests persist a backoff, including browser failures and app restarts", async t => {
  const f = await fixture(t);
  await appendEntries(f.journal, [{ ...row, updatedAt: 1 }]);
  // appendEntries timestamps updates; use a prior checkedAt to make the first check due.
  await appendEntries(f.journal, [{ ...row, recoveryCheckedAt: 1 }]);
  const calls: string[] = [];
  const run = async ({ action }: { action: string }) => { calls.push(action); throw Error("offline"); };
  await processRepairQueue(f.root, run, () => false);
  await processRepairQueue(f.root, run, () => false);
  assert.deepEqual(calls, ["recover_task"]);
  assert.equal((await episodeRecords(f.journal)).get(row.feedId)?.recoveryAttempts, 1);
});
test("an ambiguous creation receipt is never retried or reclassified as a definite rejection", async t => {
  const f = await fixture(t, { ...row, stage: "upload_failed", allowRebuild: true, declaration: 1 });
  await saveRebuild(f.dir, { uid, topic, title, count: 2, batchKey: "c".repeat(64),
    folder: "full-test", manifest: "d".repeat(64), phase: "creating", publishedIds: [], updatedAt: 1 });
  const page = { evaluate: async (_: unknown, request: { body: { need_show_offline: boolean } }) => {
    assert.equal(request.body.need_show_offline, true);
    return { body: { success: true, result: { topic_list: [], has_more: false } } };
  } } as unknown as Page;
  const result = await recoverRepairTask({ ...f.args, page });
  assert.equal(result.state, "waiting");
  assert.match(result.note, /禁止重复创建/);
  assert.equal((await readRebuild(f.dir))?.phase, "creating");
  assert.equal((await episodeRecords(f.journal)).get(row.feedId)?.stage, "upload_failed");
});
test("approved missing episode recovery identifies all blank bound videos before releasing insertion", async t => {
  const f = await fixture(t, { ...row, stage: "approved", note: "无法确认缺集位置" });
  let identified = 0;
  const result = await recoverRepairTask({ ...f.args,
    readLive: async () => ({ ...detail(), catalog: { topic, title, count: 2, status: 1 },
      sources: [], unresolved: [], duplicates: [], count: 2 }) as CatalogDrama,
    identifyBlanks: async () => { identified++; return { total: 3, matched: 3 }; },
  });
  assert.equal(identified, 1);
  assert.equal(result.state, "resumed");
  assert.equal((await episodeRecords(f.journal)).get(row.feedId)?.note, undefined);
});

test("a verified published prefix resumes from its checkpoint without resubmitting its receipts", async t => {
  const f = await fixture(t, { ...row, stage: "upload_failed", allowRebuild: true, declaration: 1 });
  const folder = "full-test", stage = join(f.dir, "rebuild", folder);
  await mkdir(stage, { recursive: true });
  const cover = join(stage, "cover-3x4.jpg");
  await writeFile(cover, "cover");
  const fingerprint = createHash("sha256").update(await digest(cover));
  for (const n of [1, 2, 3]) {
    const name = episodeFileName(title, n), file = join(stage, name);
    await writeFile(file, `episode${n}`);
    const sha = await digest(file);
    fingerprint.update(JSON.stringify([name, sha, 1]));
    if (n === 1) {
      await appendEntries(f.journal, [{ ...row, stage: "upload_failed", sha, declaration: 1, allowRebuild: true }]);
    }
  }
  const state = await saveRebuild(f.dir, { uid, topic, title, count: 3, batchKey: "c".repeat(64), folder,
    manifest: fingerprint.digest("hex"), phase: "publishing", publishedIds: [], newTopic: "777",
    pendingCount: 2, pendingIds: ["12", "21"], updatedAt: 1 });
  const named = { ...detail(), topic_id: "777", feed_list: detail().feed_list.map((feed, i) => ({ ...feed, desc: episodeFileName(title, i + 1).slice(0, -4) })) };
  const page = { evaluate: async () => ({ body: { success: true, result: named } }) } as unknown as Page;
  // Missing accepted file must block requeue, but the independently verified
  // platform prefix is durable and will never be published again.
  await assert.rejects(recoverRepairTask({ ...f.args, page }), /ENOENT|验收|成片/);
  const saved = await readRebuild(f.dir);
  assert.equal(saved?.newTopic, state.newTopic);
  assert.equal(saved?.phase, "verifying");
  assert.deepEqual(saved?.publishedIds, ["21", "12"]);
  assert.equal(saved?.pendingIds, undefined);
  assert.equal((await episodeRecords(f.journal)).get(row.feedId)?.stage, "upload_failed");
  const ep = (await episodeRecords(f.journal)).get(row.feedId)!;
  const accepted = join(f.dir, row.feedId, "已验收", ep.sha!);
  await mkdir(accepted, { recursive: true });
  await copyFile(join(stage, episodeFileName(title, 1)), join(accepted, episodeFileName(title, 1)));
  assert.equal((await recoverRepairTask({ ...f.args, page })).state, "resumed");
  assert.equal((await episodeRecords(f.journal)).get(row.feedId)?.stage, "pending_upload");
  assert.deepEqual((await readRebuild(f.dir))?.publishedIds, ["21", "12"]);
});

test("partial synchronization checks only rejected IDs from the exact pending batch", async t => {
  const f = await fixture(t, { ...row, stage: "upload_failed", allowRebuild: true, declaration: 1 });
  await saveRebuild(f.dir, { uid, topic, title, count: 2, batchKey: "c".repeat(64), folder: "full-test",
    manifest: "d".repeat(64), phase: "publishing", publishedIds: [], newTopic: "777",
    pendingCount: 2, pendingIds: ["21", "22"], updatedAt: 1 });
  const one = detail(["21"]);
  const page = {
    url: () => "https://mcn.pinduoduo.com/home/creator/shortplayManage?uid=123",
    evaluate: async (_: unknown, request: { endpoint: string }) => ({ body: { success: true,
      result: request.endpoint.endsWith("/detail") ? { ...one, feeds_count: 1, topic_id: "777" } : {
        total: 2, feeds: [
          { feedId: "22", desc: title + "-第2集", memo: "剪辑混乱" },
          { feedId: "999", desc: title + "-第1集", memo: "这是原剧旧拒绝，不能混入新批次" },
        ],
      } } }),
  } as unknown as Page;
  const result = await recoverRepairTask({ ...f.args, page });
  assert.equal(result.state, "editing");
  assert.deepEqual(result.issues, [{ feedId: "22", position: 2, topic: "777", reason: "剪辑混乱" }]);
  assert.equal((await readRebuild(f.dir))?.phase, "publishing");
  assert.equal((await episodeRecords(f.journal)).get(row.feedId)?.stage, "upload_failed");
});

test("blank topic names are recovered by exact work ID rather than work ordering", async () => {
  const page = {
    url: () => "https://mcn.pinduoduo.com/home/creator/shortplayManage?uid=123",
    evaluate: async (_: unknown, request: { endpoint: string }) => ({ body: { success: true,
      result: request.endpoint.endsWith("/detail")
        ? { ...detail(), feed_list: detail().feed_list.map(feed => ({ ...feed, desc: "" })) }
        : { total: 2, feeds: [ { feedId: "12", desc: title + "-第2集" }, { feedId: "21", desc: title + "-第1集" } ] },
    } }),
  } as unknown as Page;
  const result = await readNamedTopic(page, uid, topic);
  assert.deepEqual(result.feed_list.map(feed => feed.desc), [title + "-第1集", title + "-第2集"]);
});
