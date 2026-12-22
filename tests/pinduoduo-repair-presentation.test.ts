import assert from "node:assert/strict";
import test from "node:test";
import { episodeRanges, rebuildLabel, repairIssue, type RepairDrama } from "../src/platforms/pinduoduo-drama/episodes";

test("episode groups preserve real numbers, sort and deduplicate without inventing missing episodes", () => {
  assert.deepEqual(episodeRanges([33, 3, 2, 4, 23, 29, 2]), ["2–4", "23", "29", "33"]);
  assert.deepEqual(episodeRanges([]), []);
});

test("publishing failures and uncertain receipts have distinct labels with actionable reasons", () => {
  const drama = { episodes: [{ stage: "upload_failed", note: "发布失败：账号未完成实名认证" }], rebuild: { phase: "uploading" }, dramaAuditReason: "与站内已有短剧重复，全剧不予分发。" } as RepairDrama;
  assert.equal(rebuildLabel(drama), "重建失败");
  assert.match(repairIssue(drama), /实名认证.*与站内已有短剧重复/);
  drama.rebuild!.phase = "publishing";
  assert.equal(rebuildLabel(drama), "发布结果待核对");
  assert.equal(repairIssue({ episodes: [] } as unknown as RepairDrama), "");
});
