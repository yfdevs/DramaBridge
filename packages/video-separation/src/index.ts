import { readdir, mkdir, stat, rename, writeFile, rm, copyFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { matchBaiduEpisodeIndex } from "../../baidu-netdisk-automation/src/workflows/episode-index.js";
import {
  encodeMinimumBitrate, ffmpeg, fileHash, frameTolerance, loadManifest, minimumBitrate,
  pipelineRevision, probeVideo, reuseVideo, saveManifest, verifyVideo,
  type Log, type Manifest, type VideoInfo,
} from "./pipeline.js";

export async function scanEpisodes(directory: string) {
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /\.(mp4|mov|mkv|m4v)$/i.test(entry.name))
    .map(entry => ({ name: entry.name, index: matchBaiduEpisodeIndex(entry.name), path: path.join(directory, entry.name) }))
    .filter((entry): entry is typeof entry & { index: number } => entry.index !== undefined)
    .sort((a, b) => a.index - b.index);
  if (!files.length) throw new Error("目录中没有匹配到剧集视频");
  if (new Set(files.map(file => file.index)).size !== files.length) throw new Error("目录存在重复集号，请只保留一个视频版本");
  return files;
}

export function segmentPlan(duration: number, seconds: number, _frameRate?: number) {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isInteger(seconds) || seconds < 1 || seconds > 3600)
    throw new Error("时长无效（每集须为 1–3600 秒）");
  // Keep an incomplete final episode with the preceding episode.
  const count = Math.max(1, Math.floor(duration / seconds + 1e-9));
  return Array.from({ length: count }, (_, index) => ({
    start: index * seconds, duration: index === count - 1 ? duration - index * seconds : seconds,
  }));
}

type Progress = (message: string) => void | Promise<void>;
type Episode = Awaited<ReturnType<typeof scanEpisodes>>[number];
const hashValues = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function sourceIdentity(files: Episode[], progress?: Progress) {
  const metadata = [], hashes = [];
  for (const [index, file] of files.entries()) {
    await progress?.(`正在核对源视频 ${index + 1}/${files.length}`);
    const before = await stat(file.path);
    hashes.push(await fileHash(file.path));
    const after = await stat(file.path);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs)
      throw new Error(`读取期间源视频已变化：${file.name}`);
    metadata.push([file.path, before.size, before.mtimeMs]);
  }
  return { fingerprint: hashValues(metadata), sourceHash: hashValues(hashes) };
}

async function prepare(directory: string, seconds: number, mode: "split" | "bitrate", progress: Progress) {
  const files = await scanEpisodes(directory);
  await progress("正在核对源视频");
  const identity = await sourceIdentity(files, progress);
  const source = path.resolve(directory);
  const output = path.join(path.dirname(source), path.basename(source) + (mode === "split" ? `-视频分离${seconds}s` : "-码率优化"));
  const work = path.join(output, ".video-separation-cache");
  await mkdir(work, { recursive: true });
  const manifestPath = path.join(work, "manifest.json");
  const previous = await loadManifest(manifestPath);
  if (previous && (previous.fingerprint !== identity.fingerprint
    || (previous.sourceHash && previous.sourceHash !== identity.sourceHash)
    || (mode === "split" && previous.seconds !== seconds)))
    throw new Error("源视频已变化或秒数设置不一致，请移动已有输出目录后重新处理，避免混用旧视频");
  // Previous releases did not certify merge completeness or segment identity.
  const manifest: Manifest = previous?.revision === pipelineRevision && previous.mode === mode
    ? previous : { ...identity, revision: pipelineRevision, mode, ...(mode === "split" ? { seconds } : {}), outputs: {} };
  manifest.outputs ??= {};
  await saveManifest(manifestPath, manifest);
  const infos: VideoInfo[] = [];
  for (const file of files) infos.push(await probeVideo(file.path));
  return { files, infos, output, work, manifest, save: () => saveManifest(manifestPath, manifest),
    checkSources: async () => {
      await progress("正在确认源视频未变化");
      const current = await sourceIdentity(await scanEpisodes(directory));
      if (current.fingerprint !== identity.fingerprint || current.sourceHash !== identity.sourceHash)
        throw new Error("处理期间源视频已变化，本次结果未确认完成，请检查源目录");
    } };
}

async function optimizeEpisodeBitrates(directory: string, progress: Progress, log: Log) {
  const task = await prepare(directory, 0, "bitrate", progress);
  const { files, infos, output, work, manifest } = task;
  for (const [index, file] of files.entries()) {
    const info = infos[index];
    const compliant = info.bitrate >= minimumBitrate;
    const name = compliant ? file.name : path.parse(file.name).name + ".mp4";
    const target = path.join(output, name);
    const checks = { minimumBitrate, requireAudio: info.hasAudio };
    if (await reuseVideo(target, manifest.outputs![name], 0, info.duration, log, checks)) {
      await progress(`已核验并跳过 ${index + 1}/${files.length}`);
      continue;
    }
    await progress(`${compliant ? "码率合格，正在复制" : "正在优化码率"} ${index + 1}/${files.length}`);
    const temporary = path.join(work, `${index + 1}.partial${path.extname(name)}`);
    await rm(temporary, { force: true });
    if (compliant) {
      await copyFile(file.path, temporary);
      try { await verifyVideo(temporary, info.duration, log, checks); }
      catch (error) { await rm(temporary, { force: true }); throw error; }
    } else {
      await encodeMinimumBitrate(file.path, temporary, 0, info.duration, log,
        () => progress(`码率不足，正在自动调整 ${index + 1}/${files.length}`));
    }
    const hash = await fileHash(temporary);
    await rename(temporary, target);
    manifest.outputs![name] = { hash, start: 0, duration: info.duration };
    await task.save();
  }
  await task.checkSources();
  log("码率优化完成", { output, count: files.length });
  return { output, count: files.length };
}

function canCopyMerge(infos: VideoInfo[]) {
  return infos.every(info => info.signature === infos[0].signature
    && Math.abs(info.start) <= frameTolerance(info.rate)
    && (!info.hasAudio || (Math.abs(info.audioDuration - info.duration) <= frameTolerance(info.rate)
      && Math.abs(info.audioStart) <= frameTolerance(info.rate))));
}
const concatList = (files: { path: string; duration: number }[]) => files.map(file =>
  `file '${file.path.replace(/\\/g, "/").replace(/'/g, "'\\''")}'\nduration ${file.duration}`,
).join("\n");

async function mergeVideos(task: Awaited<ReturnType<typeof prepare>>, progress: Progress, log: Log) {
  const { files, infos, work, manifest } = task;
  const merged = path.join(work, "merged.mp4");
  const duration = infos.reduce((total, info) => total + info.duration, 0);
  const tolerance = Math.max(...infos.map(info => frameTolerance(info.rate)));
  const requireAudio = infos.some(info => info.hasAudio);
  if (await reuseVideo(merged, manifest.merged, 0, duration, log, { tolerance, requireAudio })) {
    log("合并结果就绪", { duration, reused: true });
    return { merged, duration };
  }
  await progress("正在合并视频");
  const list = path.join(work, "inputs.txt"), temporary = path.join(work, "merged.partial.mp4");
  const concat = () => ffmpeg(["-f", "concat", "-safe", "0", "-auto_convert", "1", "-i", list,
    "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", temporary], log);
  await rm(temporary, { force: true });
  let copied = false;
  if (canCopyMerge(infos)) {
    try {
      await writeFile(list, concatList(files.map((file, index) => ({ path: file.path, duration: infos[index].duration }))));
      await concat();
      await verifyVideo(temporary, duration, log, { tolerance, requireAudio });
      copied = true;
    } catch (error) {
      log("无损合并校验失败，回退规范化合并", { error: String(error) });
      await rm(temporary, { force: true });
    }
  }
  const normalized: string[] = [];
  if (!copied) {
    // One encoder and parameter set avoids incompatible H.264 headers.
    const groups = new Map<string, { info: VideoInfo; count: number }>();
    for (const info of infos) {
      const key = `${info.width}x${info.height}@${info.rate}`;
      groups.set(key, { info, count: (groups.get(key)?.count ?? 0) + 1 });
    }
    const reference = [...groups.values()].sort((a, b) => b.count - a.count)[0].info;
    const width = Math.ceil(reference.width / 2) * 2, height = Math.ceil(reference.height / 2) * 2;
    for (const [index, file] of files.entries()) {
      const info = infos[index];
      await progress(`正在准备合并 ${index + 1}/${files.length}`);
      const destination = path.join(work, `normalized-${index + 1}.mp4`);
      await rm(destination, { force: true });
      await ffmpeg(["-copyts", "-i", file.path,
        ...(!info.hasAudio ? ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"] : []),
        "-map", "0:v:0", "-map", info.hasAudio ? "0:a:0" : "1:a:0",
        "-vf", `setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${reference.rate},format=yuv420p`,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-video_track_timescale", "90000",
        "-af", `asetpts=PTS-(${info.hasAudio ? info.start : 0})/TB,aresample=48000:async=1:first_pts=0,apad,atrim=duration=${info.duration}`,
        "-c:a", "aac", "-ar", "48000", "-ac", "2", "-t", String(info.duration), destination], log);
      await verifyVideo(destination, info.duration, log, { requireAudio: true, tolerance: Math.max(tolerance, frameTolerance(reference.rate)) });
      normalized.push(destination);
    }
    await writeFile(list, concatList(normalized.map((file, index) => ({ path: file, duration: infos[index].duration }))));
    await concat();
    await verifyVideo(temporary, duration, log, { requireAudio: true, tolerance });
  }
  const hash = await fileHash(temporary);
  await rename(temporary, merged);
  manifest.merged = { hash, start: 0, duration };
  manifest.outputs = {};
  await task.save();
  for (const file of normalized) await rm(file, { force: true });
  log("合并结果就绪", { duration, reused: false });
  return { merged, duration };
}

const running = new Set<string>();
export async function separateVideos(directory: string, seconds: number, progress: Progress = () => {}, log: Log = (message, detail) => console.log("[video-separation]", message, detail ?? ""), options: { mergeAndSplit?: boolean } = {}) {
  const key = path.resolve(directory);
  if (running.has(key)) throw new Error("该目录已有视频任务正在处理");
  running.add(key);
  try {
    if (options.mergeAndSplit === false) return await optimizeEpisodeBitrates(directory, progress, log);
    segmentPlan(1, seconds);
    const task = await prepare(directory, seconds, "split", progress);
    const { merged, duration } = await mergeVideos(task, progress, log);
    const mergedInfo = await probeVideo(merged);
    const plan = segmentPlan(duration, seconds, mergedInfo.rate);
    for (const [index, part] of plan.entries()) {
      const name = `第${index + 1}集.mp4`, target = path.join(task.output, name);
      if (await reuseVideo(target, task.manifest.outputs![name], part.start, part.duration, log,
        { minimumBitrate, requireAudio: mergedInfo.hasAudio })) {
        await progress(`已核验并跳过 ${index + 1}/${plan.length}`);
        continue;
      }
      await progress(`正在补充分离 ${index + 1}/${plan.length}`);
      const temporary = path.join(task.work, `第${index + 1}集.partial.mp4`);
      await encodeMinimumBitrate(merged, temporary, part.start, part.duration, log,
        () => progress(`码率不足，正在自动调整 ${index + 1}/${plan.length}`));
      const hash = await fileHash(temporary);
      await rename(temporary, target);
      task.manifest.outputs![name] = { hash, start: part.start, duration: part.duration };
      await task.save();
    }
    await task.checkSources();
    // Remove obsolete generated episodes after all replacement outputs are verified.
    for (const name of await readdir(task.output)) {
      const match = /^第([1-9]\d*)集\.mp4$/.exec(name);
      if (match && Number(match[1]) > plan.length) {
        await rm(path.join(task.output, name), { force: true });
        delete task.manifest.outputs![name];
      }
    }
    await task.save();
    log("任务完成", { output: task.output, count: plan.length });
    return { output: task.output, count: plan.length };
  } finally { running.delete(key); }
}
