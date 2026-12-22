import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cleanupCompletedDrama } from "../src/repair/cleanup.js";
import { appendEntries, episodeRecords, listEpisodeHistory, type Entry } from "../src/repair/episode-journal.js";
import { readRebuild, saveRebuild } from "../src/repair/rebuild-log.js";

const target = { accountKey: "a".repeat(64), uid: "123", topic: "7" };
async function fixture(t: test.TestContext, stage: Entry["stage"] = "replaced") {
  const root = await mkdtemp(join(tmpdir(), "pdd-completed-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, target.accountKey, target.uid, target.topic);
  const folder = join(dir, "11", "已验收");
  await mkdir(folder, { recursive: true });
  const journal = join(dir, "history.jsonl");
  await appendEntries(journal, [{ feedId: "11", position: 1, title: "清理测试剧", stage, order: ["11"], count: 1, time: Date.now(), newId: "22", sha: "b".repeat(64), editPlan: "保留的实际方案", editPlanSha: "b".repeat(64) }]);
  await writeFile(join(folder, "成片.mp4"), "accepted media");
  await writeFile(join(folder, "音轨.wav"), "audio");
  await writeFile(join(folder, "封面.jpg"), "image");
  await writeFile(join(folder, "核对.json"), '{"keep":true}');
  return { root, dir, folder, journal };
}

test("completed cleanup previews first, rejects stale plans, removes only local media and preserves task history", async t => {
  const { root, folder, journal } = await fixture(t);
  const shared = join(root, "共享网盘缓存.mp4");
  await writeFile(shared, "shared original");
  const preview = await cleanupCompletedDrama(root, target);
  assert.ok(preview.preview);
  assert.equal(preview.count, 3);
  assert.equal(await readFile(join(folder, "成片.mp4"), "utf8"), "accepted media");
  await assert.rejects(cleanupCompletedDrama(root, { ...target, confirmed: true }), /重新预览/);
  await writeFile(join(folder, "成片.mp4"), "changed accepted media");
  await assert.rejects(cleanupCompletedDrama(root, { ...target, confirmed: true, revision: preview.revision }), /素材已变化/);
  const latest = await cleanupCompletedDrama(root, target);
  const result = await cleanupCompletedDrama(root, { ...target, confirmed: true, revision: latest.revision });
  assert.equal(result.cleaned, true);
  assert.equal(result.count, 3);
  await assert.rejects(stat(join(folder, "成片.mp4")), { code: "ENOENT" });
  assert.equal(await readFile(join(folder, "核对.json"), "utf8"), '{"keep":true}');
  assert.equal(await readFile(shared, "utf8"), "shared original");
  const row = (await episodeRecords(journal)).get("11")!;
  assert.equal(row.stage, "replaced");
  assert.equal(row.newId, "22");
  assert.equal(row.editPlan, "保留的实际方案");
  assert.ok(row.cleanedAt);
  assert.equal((await listEpisodeHistory(root))[0]?.cleanedAt, row.cleanedAt);
  assert.equal((await cleanupCompletedDrama(root, target)).count, 0);
});

test("unfinished and unverified rebuild tasks cannot be cleaned", async t => {
  const { root, dir, folder } = await fixture(t, "upload_failed");
  await assert.rejects(cleanupCompletedDrama(root, target), /仅可清理全部/);
  const journal = join(dir, "history.jsonl");
  await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(row => ({ ...row, stage: "rebuilt" })));
  await assert.rejects(cleanupCompletedDrama(root, target), /重建尚未核对完成/);
  await saveRebuild(dir, { uid: target.uid, topic: target.topic, title: "清理测试剧", count: 1, batchKey: "c".repeat(64), phase: "downloading", publishedIds: [], updatedAt: Date.now() });
  await assert.rejects(cleanupCompletedDrama(root, target), /重建尚未核对完成/);
  assert.ok(await stat(join(folder, "成片.mp4")));
});

test("verified completed rebuild media can be cleaned while the new-topic receipt remains readable", async t => {
  const { root, dir, folder } = await fixture(t, "rebuilt");
  await saveRebuild(dir, { uid: target.uid, topic: target.topic, title: "清理测试剧", count: 1, batchKey: "c".repeat(64),
    phase: "done", folder: "full-test", manifest: "d".repeat(64), newTopic: "8", publishedIds: ["22"], updatedAt: Date.now() });
  const preview = await cleanupCompletedDrama(root, target);
  const result = await cleanupCompletedDrama(root, { ...target, confirmed: true, revision: preview.revision });
  assert.equal(result.cleaned, true);
  assert.equal((await readRebuild(dir))?.newTopic, "8");
  assert.equal((await listEpisodeHistory(root))[0]?.rebuild?.phase, "done");
  await assert.rejects(stat(join(folder, "成片.mp4")), { code: "ENOENT" });
});

test("directory junctions cannot redirect completed cleanup outside the task", async t => {
  const { root, dir, folder } = await fixture(t);
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "必须保留.mp4"), "keep");
  await symlink(outside, join(dir, "redirect"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(cleanupCompletedDrama(root, target), /包含链接/);
  assert.equal(await readFile(join(outside, "必须保留.mp4"), "utf8"), "keep");
  assert.ok(await stat(join(folder, "成片.mp4")));
});
