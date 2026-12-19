import assert from "node:assert/strict";
import test from "node:test";
import { batchOrder, checkCorrections } from "../src/repair/episode-corrections.js";
import type { Entry } from "../src/repair/episode-journal.js";
import { sameEpisodeAudio, uploadTargets } from "../src/repair/episode-reference.js";
import { resolveEpisodes } from "../src/repair/episode-works.js";

const title = "纸飞机",
  order = ["101", "103", "104"],
  sha = "a".repeat(64);
const d = resolveEpisodes(
  {
    topic_id: "700",
    topic_title: title,
    topic_cover: "cover",
    creator_type: 1,
    status: 0,
    feeds_count: 3,
    order,
    feed_list: order.map((feed_id) => ({
      feed_id,
      status: feed_id === "101" ? 1 : 3,
      desc: title + "-第" + feed_id.at(-1) + "集",
      publish_time: 100,
    })),
  },
  [{ feedId: "102", desc: title + "-2", status: 202, publishTime: 100 }],
  [],
  4,
);
function records(old = false) {
  const result = new Map<string, Entry>();
  for (const n of [2, 3, 4]) {
    const feedId = String(100 + n);
    const position = old && n > 2 ? n - 1 : n;
    const entry: Entry = {
      title,
      position,
      order,
      feedId,
      newId: String(200 + n),
      unbound: n === 2,
      sha,
      stage: "approved",
      time: 1,
    };
    result.set(feedId, entry);
  }
  return result;
}
const members = [2, 3, 4].map((position) => ({
  position,
  feedId: String(100 + position),
  newId: String(200 + position),
}));

test("audio verification is scoped to the exact approved copy and the submitted work", () => {
  const rows = records();
  const input = members.map((m) => ({ ...m, sha }));
  const works = members.map((m) => ({
    feedId: m.newId, desc: title + " - 第" + m.position + "集", publishTime: 1100,
  })).reverse();
  assert.deepEqual(uploadTargets(title, rows, input, works).map((t) => t.work.feedId), ["202", "203", "204"]);
  assert.throws(() => uploadTargets(title, rows, [...input, input[0]!], works), /重复/);
  assert.throws(() => uploadTargets(title, rows, [{ ...input[0]!, sha: "9".repeat(64) }], works), /验收/);
  assert.throws(() => uploadTargets(title, rows, input, works.slice(1)), /唯一/);
  assert.throws(() => uploadTargets(title, rows, input, [...works, works[0]!]), /唯一/);
  assert.throws(() => uploadTargets(title, rows, input, works.map((w) => ({ ...w, publishTime: 130001 }))), /唯一/);
  assert.throws(() => uploadTargets(title, rows, input, works.map((w) => ({ ...w, desc: "同名测试 - 第2集" }))), /唯一/);
  rows.get("102")!.stage = "accepted";
  assert.throws(() => uploadTargets(title, rows, input, works), /查审/);
});

test("batch inserts the missing work once and replaces the two later works by exact ID", () => {
  const rows = records();
  assert.deepEqual(batchOrder(d, rows, members, 4), ["101", "202", "203", "204"]);
  assert.deepEqual(d.order, ["101", "103", "104"]);
  assert.throws(() => batchOrder(d, rows, members.slice(1), 4), /漏集/);
  assert.throws(() => batchOrder(d, rows, members, 5), /计划/);
  rows.get("104")!.stage = "review";
  assert.throws(() => batchOrder(d, rows, members, 4), /复审/);
  assert.throws(() => batchOrder({ ...d, order: ["103", "101", "104"] }, rows, members, 4), /顺序/);
});

test("old receipts can only be corrected together with verified names and hashes", () => {
  const rows = records(true);
  const changes = members.slice(1).map((m) => ({ ...m, from: m.position - 1, sha }));
  assert.equal(checkCorrections(d, rows, changes).length, 2);
  assert.throws(() => checkCorrections(d, rows, changes.slice(0, 1)), /错号/);
  assert.throws(
    () =>
      checkCorrections(
        d,
        rows,
        changes.map((m) => ({ ...m, sha: "0".repeat(64) })),
      ),
    /不符/,
  );
  assert.throws(
    () =>
      checkCorrections({ ...d, sources: d.sources.filter((s) => s.position !== 4) }, rows, changes),
    /不符/,
  );
  rows.get("103")!.stage = "sending";
  assert.throws(() => checkCorrections(d, rows, changes), /进行中/);
});

test("reference audio must agree in three independent windows, not only at the beginning", () => {
  let seed = 1;
  const audio = Float32Array.from(
    { length: 40000 },
    () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32 - 0.5,
  );
  const shifted = new Float32Array(audio.length + 44);
  shifted.set(audio, 44);
  assert.equal(sameEpisodeAudio(audio, shifted)?.length, 3);
  shifted.fill(0, 16000, 24000);
  assert.equal(sameEpisodeAudio(audio, shifted), undefined);
  assert.equal(sameEpisodeAudio(new Float32Array(40000), new Float32Array(40000)), undefined);
});
