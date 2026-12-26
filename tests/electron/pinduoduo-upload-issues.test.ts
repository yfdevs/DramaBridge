import assert from "node:assert/strict";
import test from "node:test";
import { checkPublished, handleUploadIssue } from "../../electron/platforms/pinduoduo-drama/upload-issues";
import type { RpaTask } from "../../electron/platforms/shared/rpa-backend";

const task: RpaTask = { id: 7, originalTitle: "样本", episodeCount: 51, pinduoduoAccountId: "a",
  payloadJson: { episodeCount: 51, baiduPanResourceLink: "private" }, rpaStatus: "CONFIRM_REQUIRED",
  claimTime: new Date(100000).toISOString(), reportTime: new Date(200000).toISOString(),
  resultJson: { pendingPublishBatch: 2, uploadedBatchCount: 1, totalBatchCount: 2, topicId: "23" } };
const live = { uid: "12", topic: "23", title: "样本", count: 51,
  videos: Array.from({ length: 51 }, (_, i) => ({ position: i+1, feedId: String(i+1), publishedAt: i === 50 ? 150000 : 1 })) };

test("confirmation requires a complete exact batch with unique IDs and current publication time", () => {
  assert.equal(checkPublished(task, live).members.length, 1);
  for (const invalid of [{ topic: "24" }, { count: 50 }, { title: "同名" }, { videos: live.videos.slice(1) },
    ...[{ position: 50 }, { feedId: "50" }, { publishedAt: 1 }].map(change => ({
      videos: [...live.videos.slice(0, 50), { ...live.videos[50], ...change }] }))])
    assert.throws(() => checkPublished(task, { ...live, ...invalid }));
});

test("recheck blocks changed task, incomplete evidence and uncertain retries", async () => {
  let current = task;
  const writes: boolean[] = [];
  const run = (action: string, args = {}, read = async () => live) => handleUploadIssue({
    uploadIssues: async () => [current],
    resolveUploadIssue: async (_, published) => { writes.push(published); },
  }, "a", { action, accountTaskId: 7, ...args }, read);
  const result = await run("inspect_publish_batch");
  assert.ok(result.proof);
  const args = { proof: result.proof, confirmed: true, batchNo: 2 };
  await assert.rejects(run("retry_failed_upload", { confirmed: true, revision: result.revision }));
  await assert.rejects(run("confirm_publish_batch", args, async () => ({ ...live, count: 50 })));
  await assert.rejects(run("confirm_publish_batch", args, async () => { current = { ...task, attemptCount: 2 }; return live; }));
  assert.deepEqual(writes, []);
  current = task;
  await run("confirm_publish_batch", args);
  current = { ...task, rpaStatus: "FAILED", resultJson: { stage: "DOWNLOAD" } };
  const issues = await run("upload_issues");
  assert.ok(!JSON.stringify(issues).includes("private"));
  await run("retry_failed_upload", { confirmed: true, revision: issues.rows![0]!.revision });
  assert.deepEqual(writes, [true, false]);
});
