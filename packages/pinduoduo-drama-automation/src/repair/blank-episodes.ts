import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { createVideoLookup } from "./episode-api.js";
import { copyVerified, referenceAudio, sameEpisodeAudio, saveReferenceProof } from "./episode-reference.js";
import { digest, downloadOriginal, episodeFileName } from "./episode-media.js";
import { fullDramaFiles, type RebuildResources } from "./rebuild-media.js";
import type { RepairDrama } from "./episode-works.js";
import { log } from "../shared/logger.js";

export type AudioCandidate = { position: number; scores: number[] };
export type BlankMatch = {
  feedId: string;
  candidates: AudioCandidate[];
  position?: number;
  reason?: string;
  state: "matched" | "unmatched" | "ambiguous" | "conflict";
};

// A gap or the platform's array order is never evidence of an episode number.
// Check the complete master set, including already named/occupied episodes.
export function resolveBlankMatches(
  rows: { feedId: string; candidates: AudioCandidate[] }[],
  occupied: { feedId: string; position: number }[],
): BlankMatch[] {
  return rows.map(row => {
    if (!row.candidates.length) return { ...row, state: "unmatched", reason: "未匹配到同一集的母版，需人工核对" };
    if (row.candidates.length !== 1) return { ...row, state: "ambiguous", reason: "匹配到多集相似母版，未自动补号" };
    const position = row.candidates[0]!.position;
    if (occupied.some(ep => ep.position === position && ep.feedId !== row.feedId) ||
        rows.some(other => other.feedId !== row.feedId && other.candidates.length === 1 && other.candidates[0]!.position === position))
      return { ...row, state: "conflict", reason: "匹配集号与其他原视频冲突，未自动补号" };
    return { ...row, state: "matched", position };
  });
}

export async function discoverBlankEpisodes(
  page: Page,
  uid: string,
  dir: string,
  drama: RepairDrama,
  options: RebuildResources,
  readLive: () => Promise<RepairDrama>,
  verifyAccount: () => Promise<void>,
  includeAllBlank = false,
) {
  if (!options.resolveFullDrama || !options.ensureBaiduNetdiskResource) throw Error("未配置全集来源或百度网盘下载器");
  const title = drama.topic_title;
  const issues = includeAllBlank
    ? drama.feed_list.filter(feed => !feed.desc?.trim() && !(typeof feed.title === "string" && feed.title.trim())).map(feed => ({ feedId: feed.feed_id }))
    : drama.unresolved;
  const targets = issues.map(issue => {
    const feed = drama.feed_list.find(f => f.feed_id === issue.feedId);
    if (!feed || feed.desc?.trim() || (typeof feed.title === "string" && feed.title.trim()) || !feed.publish_time)
      throw Error("仅支持仍绑定在原剧中、名称为空且发布时间明确的问题视频；其他集号冲突需人工核对");
    return feed;
  });
  if (!targets.length) return { title, uid, topic: drama.topic_id, results: [], matched: 0, total: 0 };
  if (targets.length > 30) throw Error("空白作品超过 30 条，请先核对原剧身份和平台数据");
  const { shareText } = await options.resolveFullDrama(title);
  const cached = options.downloadedOriginal?.(title, shareText);
  const download = () => options.ensureBaiduNetdiskResource!({
    shareText, resourceName: title, episodeCount: drama.count,
    localEpisodeVideoRoot: join(dir, "references"), downloadEpisodeVideos: true,
    downloadAssetMaterials: false, signal: options.signal,
  });
  let resource = cached ? { localPath: cached } : await download();
  if (!resource?.localPath) throw Error("未取得网盘全集目录");
  // Missing/duplicate/out-of-range master numbers abort before any proof is written.
  let masters: string[];
  try { masters = await fullDramaFiles(resource.localPath, title, drama.count); }
  catch (error) {
    if (!cached || !(error instanceof Error) || !error.message.startsWith("网盘全集缺第")) throw error;
    // A previously completed partial download is not a complete reference set.
    resource = await download();
    if (!resource?.localPath) throw Error("网盘全集补齐失败，未取得目录");
    masters = await fullDramaFiles(resource.localPath, title, drama.count);
  }
  const lookup = createVideoLookup(page, uid);
  const sources = [];
  for (const feed of targets) {
    options.signal?.throwIfAborted();
    const folder = join(dir, feed.feed_id, "母版");
    await mkdir(folder, { recursive: true });
    const source = join(folder, "平台原片.mp4");
    const original = {
      feedId: feed.feed_id, position: 0, desc: "", reason: feed.reject_tip || (feed.status === 3 ? "作品失效" : ""),
      status: feed.status, durationMs: typeof feed.duration === "number" ? feed.duration : 0, publishTime: feed.publish_time,
      mediaUrl: feed.media_url, unbound: false,
    };
    await downloadOriginal(refresh => lookup(title, original, refresh), source, feed.duration);
    sources.push({ feed, source, sha: await digest(source), samples: await referenceAudio(source), candidates: [] as AudioCandidate[] });
  }
  const masterShas = [];
  for (const [index, master] of masters.entries()) {
    options.signal?.throwIfAborted();
    const masterSha = await digest(master);
    const samples = await referenceAudio(master);
    masterShas.push(masterSha);
    for (const source of sources) {
      const scores = sameEpisodeAudio(source.samples, samples);
      // fullDramaFiles validated explicit filename numbers for all 1..count.
      // This index is not a platform list position or filesystem sort order.
      if (scores) source.candidates.push({ position: index + 1, scores });
      // Keep desktop IPC and cancellation responsive during long comparisons.
      await new Promise<void>(resolve => setImmediate(resolve));
      options.signal?.throwIfAborted();
    }
    if ((index + 1) % 10 === 0 || index === masters.length - 1)
      log(options, "info", "runtime", "正在识别空白作品集号", { title, checked: index + 1, total: masters.length, works: sources.length });
  }
  await verifyAccount();
  const live = await readLive();
  if (live.topic_id !== drama.topic_id || live.topic_title !== title || live.count !== drama.count ||
      JSON.stringify(live.order) !== JSON.stringify(drama.order) ||
      targets.some(feed => {
        const current = live.feed_list.find(f => f.feed_id === feed.feed_id);
        return !current || current.publish_time !== feed.publish_time || current.desc?.trim() ||
          (typeof current.title === "string" && current.title.trim());
      })) throw Error("识别期间原剧或空白视频信息变化，未写入集号依据，请重新核对");
  const results = resolveBlankMatches(sources.map(source => ({ feedId: source.feed.feed_id, candidates: source.candidates })), live.sources);
  // Revalidate the complete candidate set: a changed non-matching master could
  // otherwise introduce a second match after the comparison finished.
  for (const [index, master] of masters.entries()) {
    options.signal?.throwIfAborted();
    if (await digest(master) !== masterShas[index]) throw Error("网盘全集在分析期间发生变化，未保存识别结果");
  }
  // Revalidate every matched original before writing the first proof.
  for (const row of results) {
    if (row.state !== "matched") continue;
    const source = sources.find(s => s.feed.feed_id === row.feedId)!;
    if (await digest(source.source) !== source.sha)
      throw Error("核对素材在分析期间发生变化，未保存识别结果");
  }
  for (const row of results) {
    if (row.state !== "matched") continue;
    const source = sources.find(s => s.feed.feed_id === row.feedId)!;
    const position = row.position!;
    const master = join(dir, row.feedId, "母版", episodeFileName(title, position));
    const masterSha = await copyVerified(masters[position - 1]!, master);
    await saveReferenceProof(dir, {
      topic: drama.topic_id, title, feedId: row.feedId, position,
      sourceSha: source.sha, masterSha, published: source.feed.publish_time!, scores: row.candidates[0]!.scores,
    });
  }
  for (const row of results) log(options, "info", "runtime", "空白作品集号识别结果", {
    title, feedId: row.feedId, state: row.state, position: row.position,
    candidates: row.candidates.map(candidate => candidate.position), reason: row.reason,
  });
  return {
    title, uid, topic: drama.topic_id, total: results.length,
    matched: results.filter(row => row.state === "matched").length, results,
    comparedEpisodes: masters.length, platformChanged: false,
  };
}
