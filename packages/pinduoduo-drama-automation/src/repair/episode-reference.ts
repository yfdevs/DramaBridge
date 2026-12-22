import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import type { Page } from "playwright";
import { z } from "zod";
import { createVideoLookup, type Topic } from "./episode-api.js";
import { acceptedVideo, digest, downloadOriginal, episodeFileName, episodePaths } from "./episode-media.js";
import { hash, id, position, type Entry } from "./episode-journal.js";
import { boundWorkNumber } from "./episode-number.js";
import { searchWorks, type RepairDrama, type WorkPage } from "./episode-works.js";
import { fullDramaFiles, type RebuildResources } from "./rebuild-media.js";

const exec = promisify(execFile);
const rate = 2000;
const proof = z.object({
  topic: id,
  feedId: id,
  title: z.string().min(1),
  position,
  sourceSha: hash,
  masterSha: hash,
  published: z.number().int().positive(),
  scores: z.array(z.number().min(0.8).max(1)).length(3),
});
const proofFile = (dir: string, feedId: string) => join(dir, feedId, "母版", "音轨核对.json");

export async function referenceAudio(file: string) {
  const { stdout } = await exec(
    resolveFfmpegExecutablePath(),
    [
      "-v",
      "error",
      "-nostdin",
      "-i",
      file,
      "-map",
      "0:a:0",
      "-vn",
      "-ac",
      "1",
      "-ar",
      String(rate),
      "-af",
      "highpass=f=140,lowpass=f=360,lowpass=f=420",
      "-f",
      "f32le",
      "-",
    ],
    { encoding: "buffer", windowsHide: true, timeout: 90000, maxBuffer: 32 * 1024 * 1024 },
  );
  return new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
}
const audio = referenceAudio;

export async function saveReferenceProof(dir: string, evidence: z.infer<typeof proof>) {
  const next = proof.parse(evidence);
  const path = proofFile(dir, next.feedId);
  await mkdir(join(dir, next.feedId, "母版"), { recursive: true });
  await writeFile(path, JSON.stringify(next), { flag: "wx" }).catch(async (error) => {
    if (error.code !== "EEXIST") throw error;
    const old = proof.parse(JSON.parse(await readFile(path, "utf8")));
    for (const key of ["feedId", "position", "sourceSha", "masterSha", "published", "topic", "title"] as const)
      if (old[key] !== next[key]) throw Error("母版核对记录有冲突，未覆盖历史证据");
  });
}

// Use three disjoint windows to distinguish real matches from recurring
// opening music. AAC priming and transcodes can shift the signal slightly.
export function sameEpisodeAudio(a: Float32Array, b: Float32Array) {
  const length = Math.min(a.length, b.length);
  if (length < rate * 15 || Math.abs(a.length - b.length) > rate * 1.5) return;
  const scores: number[] = [];
  const shifts: number[] = [];
  const width = rate * 3;
  for (const fraction of [0.2, 0.5, 0.8]) {
    const start = Math.round(length * fraction - width / 2);
    let energy = 0;
    for (let i = start; i < start + width; i++) energy += a[i]! * a[i]!;
    if (energy < 0.001) return;
    let best = 0,
      lag = 0;
    const radius = rate;
    for (let offset = -radius; offset <= radius; offset++) {
      let product = 0,
        norm = 0;
      for (let i = start; i < start + width; i++) {
        const x = b[i + offset]!;
        product += a[i]! * x;
        norm += x * x;
      }
      const score = product / Math.sqrt(energy * norm);
      if (score > best) {
        best = score;
        lag = offset;
      }
    }
    if (best < 0.8) return;
    scores.push(Math.min(1, best));
    shifts.push(lag);
  }
  if (Math.max(...shifts) - Math.min(...shifts) > rate * 0.035) return;
  return scores;
}

export async function withReferenceNumbers(dir: string, topic: Topic): Promise<Topic> {
  const feeds = await Promise.all(
    topic.feed_list.map(async (f) => {
      if (f.desc.trim() || (typeof f.title === "string" && f.title.trim())) return f;
      const text = await readFile(proofFile(dir, f.feed_id), "utf8").catch((e) => {
        if (e.code !== "ENOENT") throw e;
        return "";
      });
      if (!text) return f;
      const p = proof.parse(JSON.parse(text));
      if (
        p.feedId !== f.feed_id ||
        p.topic !== topic.topic_id ||
        p.title !== topic.topic_title ||
        p.published !== f.publish_time
      )
        throw Error("原作品或剧目发生变化，母版核对失效");
      return {
        ...f,
        desc: episodeFileName(p.title, p.position).slice(0, -4),
        matchedByAudio: true,
      };
    }),
  );
  return { ...topic, feed_list: feeds };
}

export async function copyVerified(src: string, dest: string) {
  const sha = await digest(src);
  if (src !== dest)
    await copyFile(src, dest, constants.COPYFILE_EXCL).catch((e) => {
      if (e.code !== "EEXIST") throw e;
    });
  if ((await digest(dest)) !== sha) throw Error("目标位置已有不同版本，已保留原文件");
  return sha;
}

export const uploadCheck = z.strictObject({ feedId: id, newId: id, position, sha: hash });
type UploadCheck = z.infer<typeof uploadCheck>;

export function uploadTargets(
  title: string,
  records: Map<string, Entry>,
  members: UploadCheck[],
  works: WorkPage["feeds"],
) {
  if (
    new Set(members.map((m) => m.position)).size !== members.length ||
    new Set(members.map((m) => m.feedId)).size !== members.length ||
    new Set(members.map((m) => m.newId)).size !== members.length
  )
    throw Error("核对清单存在重复集号或视频 ID");
  return members.map((m) => {
    const row = records.get(m.feedId);
    if (
      !row || row.title !== title || row.position !== m.position || row.sha !== m.sha ||
      row.newId !== m.newId || !["review", "approved", "replaced"].includes(row.stage)
    )
      throw Error("第 " + m.position + " 集的验收版本、回执或查审状态不匹配");
    const matches = works.filter((w) => w.feedId === m.newId);
    const work = matches[0];
    const name = episodeFileName(title, m.position).slice(0, -4);
    if (
      !work || matches.length !== 1 || (work.desc?.trim() || work.title?.trim()) !== name ||
      (work.title?.trim() && work.title.trim() !== name) || !work.publishTime ||
      work.publishTime < row.time - 30_000 || work.publishTime > row.time + 120_000
    )
      throw Error("作品管理未唯一匹配补传第 " + m.position + " 集的名称和发布时间");
    return { ...m, work, publishTime: work.publishTime };
  });
}

// This is an independent content check. It never changes the episode journal,
// the receipt order, the review status or a platform binding.
export async function checkUploadedVideos(
  page: Page,
  uid: string,
  dir: string,
  drama: RepairDrama,
  records: Map<string, Entry>,
  members: UploadCheck[],
) {
  const title = drama.topic_title;
  const targets = uploadTargets(title, records, members, await searchWorks(page, uid, title, 0));
  const lookup = createVideoLookup(page, uid);
  const results = [];
  for (const { position, feedId, newId, sha, work, publishTime } of targets) {
    const source = join(dir, feedId);
    const local = await acceptedVideo(source, title, position, sha);
    const folder = join(source, "补传核对", newId);
    await mkdir(folder, { recursive: true });
    const video = join(folder, episodeFileName(title, position));
    const bound = drama.feed_list.find((f) => f.feed_id === newId);
    if (
      (records.get(feedId)?.stage === "replaced" && !bound) ||
      (bound && boundWorkNumber(title, bound.desc, bound.title) !== position)
    )
      throw Error("绑定信息已变化，未核对第 " + position + " 集");
    const uploaded = {
      position,
      feedId: newId,
      publishTime,
      desc: work.desc ?? "",
      status: work.status ?? 0,
      reason: "",
      durationMs: typeof bound?.duration === "number" ? bound.duration : 0,
      mediaUrl: bound?.media_url || work.mediaUrl,
      unbound: !bound,
    };
    // Bound works can also be read from the topic itself. A failed direct
    // transfer falls back to a fresh lookup of this exact ID in works.
    await downloadOriginal((refresh) => lookup(title, uploaded, refresh), video, uploaded.durationMs);
    const scores = sameEpisodeAudio(await audio(local), await audio(video));
    results.push({ feedId, newId, position, sha, video, uploadedSha: await digest(video), matched: !!scores, scores });
  }
  return { uid, topic: drama.topic_id, title, results };
}

export async function checkReferences(
  page: Page,
  uid: string,
  dir: string,
  drama: RepairDrama,
  records: Map<string, Entry>,
  matches: { feedId: string; position: number }[],
  options: RebuildResources,
) {
  const title = drama.topic_title;
  if (!options.resolveFullDrama || !options.ensureBaiduNetdiskResource)
    throw Error("未配置飞书或百度网盘");
  if (
    new Set(matches.map((m) => m.feedId)).size !== matches.length ||
    new Set(matches.map((m) => m.position)).size !== matches.length
  )
    throw Error("原视频或集号重复");
  const targets = matches.map((m) => {
    const feed = drama.feed_list.find((f) => f.feed_id === m.feedId);
    const actual = drama.sources.find((f) => f.feedId === m.feedId);
    const n = feed && boundWorkNumber(title, feed.desc, feed.title);
    if (
      !feed ||
      !feed.publish_time ||
      m.position > drama.count ||
      (n && n !== m.position) ||
      (actual && actual.position !== m.position) ||
      drama.duplicates.includes(m.position) ||
      drama.sources.some((x) => x.position === m.position && x.feedId !== m.feedId)
    )
      throw Error("母版候选与在剧作品不一致，请按原视频 ID 核对");
    return { ...m, feed };
  });
  const { shareText } = await options.resolveFullDrama(title);
  const positions = targets.map((t) => t.position);
  const localPath = options.downloadedOriginal?.(title, shareText);
  const downloaded = localPath
    ? { localPath }
    : await options.ensureBaiduNetdiskResource({
        shareText,
        resourceName: title,
        episodeCount: drama.count,
        episodeDownloadNumbers: positions,
        localEpisodeVideoRoot: join(dir, "references"),
        downloadEpisodeVideos: true,
        downloadAssetMaterials: false,
        signal: options.signal,
      });
  if (!downloaded?.localPath) throw Error("未取得网盘视频目录");
  const files = await fullDramaFiles(downloaded.localPath, title, drama.count, positions);
  const lookup = createVideoLookup(page, uid);
  const results = [];
  for (const [i, { feedId, position, feed }] of targets.entries()) {
    const folder = join(dir, feedId),
      masterFolder = join(folder, "母版");
    await mkdir(masterFolder, { recursive: true });
    const master = join(masterFolder, episodeFileName(title, position));
    const masterSha = await copyVerified(files[i]!, master);
    const existing = records.get(feedId);
    const original = existing && (await episodePaths(folder, title, existing.position)).source;
    const source =
      original && (await stat(original).catch(() => undefined))
        ? original
        : join(masterFolder, "平台原片.mp4");
    const originalFeed = {
      feedId,
      position,
      desc: feed.desc,
      reason: feed.reject_tip ?? "",
      status: feed.status,
      durationMs: typeof feed.duration === "number" ? feed.duration : 0,
      publishTime: feed.publish_time,
      mediaUrl: feed.media_url,
      unbound: false,
    };
    await downloadOriginal(
      (refresh) => lookup(title, originalFeed, refresh),
      source,
      feed.duration,
    );
    const scores = sameEpisodeAudio(await audio(source), await audio(master));
    if (scores) {
      const evidence = proof.parse({
        topic: drama.topic_id,
        title,
        position,
        feedId,
        masterSha,
        sourceSha: await digest(source),
        published: feed.publish_time,
        scores,
      });
      await saveReferenceProof(dir, evidence);
    }
    results.push({ feedId, position, source, master, matched: !!scores, scores });
  }
  return { uid, topic: drama.topic_id, title, results };
}
