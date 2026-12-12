import assert from "node:assert/strict";
import test from "node:test";
import { selectDirectUploadBatch } from "../../src/app/direct-upload-scheduler.js";

const task = (id: number, account?: string, state = "queued", dramaName = `剧${id}`) => ({ id, miniProgramId: account, state, dramaName });
test("takes at most two adjacent tasks for one account without jumping the next account", () => {
  assert.deepEqual(selectDirectUploadBatch([task(1, "A"), task(2, "A"), task(3, "A")]).map(t => t.id), [1, 2]);
  assert.deepEqual(selectDirectUploadBatch([task(1, "A"), task(2, "B"), task(3, "A")]).map(t => t.id), [1]);
  assert.deepEqual(selectDirectUploadBatch([task(1, "A", "completed"), task(2, "B"), task(3, "B")]).map(t => t.id), [2, 3]);
});
test("keeps unassigned legacy tasks visible at the head and serializes shared local material", () => {
  assert.deepEqual(selectDirectUploadBatch([task(1), task(2, "A")]).map(t => t.id), [1]);
  assert.equal(selectDirectUploadBatch([task(1, "A", "queued", "同一剧"), task(2, "A", "queued", "同一剧")]).length, 1);
  assert.deepEqual(selectDirectUploadBatch([]), []);
});
