import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Page } from "playwright";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { discoverBlankEpisodes, resolveBlankMatches } from "../src/repair/blank-episodes.js";
import { resolveEpisodes } from "../src/repair/episode-works.js";
import { withReferenceNumbers } from "../src/repair/episode-reference.js";
import { replacementOrder } from "../src/repair/episode-api.js";
import { checkFailedDrama } from "../src/repair/rebuild.js";

const candidate = (position: number) => ({ position, scores: [0.96, 0.97, 0.98] });
test("blank episode discovery requires a unique master and a unique original ID per number", () => {
  assert.deepEqual(resolveBlankMatches([
    { feedId: "11", candidates: [candidate(2)] },
    { feedId: "12", candidates: [] },
    { feedId: "13", candidates: [candidate(3), candidate(4)] },
  ], []).map(row => row.state), ["matched", "unmatched", "ambiguous"]);
  assert.equal(resolveBlankMatches([{ feedId: "11", candidates: [candidate(2)] }], [{ feedId: "99", position: 2 }])[0]?.state, "conflict");
  assert.ok(resolveBlankMatches([{ feedId: "11", candidates: [candidate(2)] }, { feedId: "12", candidates: [candidate(2)] }], []).every(row => row.state === "conflict"));
});

test("full-master discovery writes verified local evidence without deleting or publishing and refuses missing/ambiguous masters", { timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pdd-blank-identify-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const masters = join(root, "masters");
  await mkdir(masters);
  for (const n of [1, 2, 3]) execFileSync(resolveFfmpegExecutablePath(), [
    "-v", "error", "-f", "lavfi", "-i", "color=size=64x64:rate=24:duration=18",
    "-f", "lavfi", "-i", `anoisesrc=color=pink:seed=${n}:sample_rate=16000:duration=18`,
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", join(masters, `${n}.mp4`),
  ], { windowsHide: true });
  const topic = {
    topic_id: "7", topic_title: "母版测试剧", status: 1, short_play_audit_status: 2,
    feeds_count: 3, order: ["11", "12", "13"],
    feed_list: [1, 2, 3].map(n => ({ feed_id: String(10 + n), desc: n === 2 ? "" : `母版测试剧-第${n}集`, status: n === 2 ? 3 : 1, reject_tip: n === 2 ? "剪辑混乱" : "", publish_time: 100 + n, duration: 18000 })),
  };
  const drama = resolveEpisodes(topic, [], [], 3);
  const options = {
    resolveFullDrama: async () => ({ shareText: "fixture" }), downloadedOriginal: () => masters,
    ensureBaiduNetdiskResource: async () => { throw Error("网盘全集缺第 3 集，补齐测试失败"); },
  };
  const prepare = async (name: string, source = 2) => {
    const dir = join(root, name);
    await mkdir(join(dir, "12", "母版"), { recursive: true });
    await copyFile(join(masters, `${source}.mp4`), join(dir, "12", "母版", "平台原片.mp4"));
    return dir;
  };
  const dir = await prepare("success");
  const result = await discoverBlankEpisodes({} as Page, "123", dir, drama, options, async () => drama, async () => {});
  assert.equal(result.matched, 1);
  assert.equal(result.results[0]?.position, 2);
  const approvedBlank = resolveEpisodes({ ...topic, feed_list: topic.feed_list.map(feed => ({ ...feed, status: 1, reject_tip: "", duration: undefined })) }, [], [], 3);
  assert.equal(approvedBlank.unresolved.length, 0);
  const approvedResult = await discoverBlankEpisodes({} as Page, "123", await prepare("approved-blank"), approvedBlank, options,
    async () => approvedBlank, async () => {}, true);
  assert.equal(approvedResult.total, 1);
  assert.equal(approvedResult.results[0]?.position, 2);
  const mapped = await withReferenceNumbers(dir, topic);
  assert.equal(mapped.feed_list[1]?.desc, "母版测试剧 - 第2集");
  assert.equal(mapped.feed_list[1]?.matchedByAudio, true);
  assert.deepEqual(replacementOrder({ ...mapped, topic_cover: "verified-cover", creator_type: 1, short_play_audit_status: 1 }, mapped.order, 2, "12", "99"), ["11", "99", "13"]);
  assert.doesNotThrow(() => checkFailedDrama({ ...resolveEpisodes(mapped, [], [], 3), catalog: { topic: "7", title: topic.topic_title, count: 3, status: 2, canDelete: true, modified: 1 } }, "7"));
  const proof = JSON.parse(await readFile(join(dir, "12", "母版", "音轨核对.json"), "utf8"));
  assert.equal(proof.scores.length, 3);
  const conflict = await discoverBlankEpisodes({} as Page, "123", await prepare("conflict", 1), drama, options, async () => drama, async () => {});
  assert.equal(conflict.results[0]?.state, "conflict");
  const changed = await prepare("changed");
  await assert.rejects(discoverBlankEpisodes({} as Page, "123", changed, drama, options,
    async () => ({ ...drama, count: 4 }), async () => {}), /原剧.*变化/);
  await assert.rejects(stat(join(changed, "12", "母版", "音轨核对.json")), { code: "ENOENT" });
  await copyFile(join(masters, "2.mp4"), join(masters, "3.mp4"));
  const ambiguous = await discoverBlankEpisodes({} as Page, "123", await prepare("ambiguous"), drama, options, async () => drama, async () => {});
  assert.equal(ambiguous.results[0]?.state, "ambiguous");
  await rm(join(masters, "3.mp4"));
  await assert.rejects(discoverBlankEpisodes({} as Page, "123", await prepare("missing"), drama, options, async () => drama, async () => {}), /缺第 3 集/);
});
