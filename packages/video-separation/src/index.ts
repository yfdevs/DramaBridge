import { readdir, mkdir, stat, rename, writeFile, rm, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { matchBaiduEpisodeIndex } from "../../baidu-netdisk-automation/src/workflows/episode-index.js";
import { concatList, copySegment, planDirectSplit, referenceVideo } from "./direct-split.js";
import { createEncoderSelector, encoderNames, type Encoder } from "./encoder.js";
import {
  DirectRenderError, encodeMinimumBitrate, ffmpeg, fileHash, frameTolerance, loadManifest, minimumBitrate,
  pipelineRevision, probeVideo, reuseVideo, saveManifest, verifyVideo,
  type Log, type Manifest, type VideoInfo,
} from "./pipeline.js";

export async function assertUploadBitrate(file: string, index: number) {
  if ((await probeVideo(file)).bitrate < minimumBitrate)
    throw new Error(`第${index}集压缩后码率不足 4 Mbps，请调整单集体积上限或目标体积`);
}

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

type ProcessingOptions = {
  mergeAndSplit?: boolean;
  preserveEpisodes?: boolean;
  // Uploads supply their validated file list and a private cache root.
  upload?: { episodes: { index: number; file: string }[]; cacheRoot: string };
};

async function prepare(directory: string, seconds: number, mode: "split" | "bitrate", progress: Progress, options: ProcessingOptions) {
  const selected = options.upload?.episodes.map(({ index, file }) => ({ index, name: path.basename(file), path: file }));
  const files = selected ?? await scanEpisodes(directory);
  if (!files.length) throw new Error("没有可处理的剧集");
  await progress("正在核对源视频");
  const identity = await sourceIdentity(files, progress);
  const source = path.resolve(directory);
  const preserve = mode === "split" && options.preserveEpisodes !== false;
  const output = options.upload
    ? path.join(options.upload.cacheRoot, hashValues([identity, mode, seconds, preserve, files.map(file => file.index)]))
    : path.join(path.dirname(source), path.basename(source) + (mode === "split" ? `-视频分离${seconds}s` : "-码率优化"));
  const work = path.join(output, ".video-separation-cache");
  await mkdir(work, { recursive: true });
  const manifestPath = path.join(work, "manifest.json");
  const previous = await loadManifest(manifestPath);
  if (previous && (previous.fingerprint !== identity.fingerprint
    || (previous.sourceHash && previous.sourceHash !== identity.sourceHash)
    || (mode === "split" && previous.seconds !== seconds)))
    throw new Error("源视频已变化或秒数设置不一致，请移动已有输出目录后重新处理，避免混用旧视频");
  // Previous releases did not certify merge completeness or segment identity.
  const manifest: Manifest = previous?.revision === pipelineRevision && previous.mode === mode && Boolean(previous.preserve) === preserve
    ? previous : { ...identity, preserve, revision: pipelineRevision, mode, ...(mode === "split" ? { seconds } : {}), outputs: {} };
  manifest.outputs ??= {};
  await saveManifest(manifestPath, manifest);
  const infos: VideoInfo[] = [];
  for (const file of files) infos.push(await probeVideo(file.path));
  return { files, infos, output, work, manifest, upload: Boolean(options.upload), save: () => saveManifest(manifestPath, manifest),
    checkSources: async () => {
      await progress("正在确认源视频未变化");
      const current = await sourceIdentity(selected ?? await scanEpisodes(directory));
      if (current.fingerprint !== identity.fingerprint || current.sourceHash !== identity.sourceHash)
        throw new Error("处理期间源视频已变化，本次结果未确认完成，请检查源目录");
    } };
}

function taskReport(log: Log) {
  const started = Date.now();
  const stats = { copied: 0, reused: 0, encoded: {} as Record<string, number> };
  return {
    stats,
    // Count the encoder that passed verification, never a failed GPU attempt.
    record(encoder: Encoder) {
      const name = encoderNames[encoder];
      stats.encoded[name] = (stats.encoded[name] ?? 0) + 1;
    },
    finish(message: string, output: string, count: number) {
      const cpu = stats.encoded[encoderNames.libx264] ?? 0;
      const hardware = count - stats.copied - stats.reused - cpu;
      log(message, { output, count, ...stats, hardware, cpu, elapsedSeconds: (Date.now() - started) / 1000 });
      return { output, count, stats };
    },
  };
}

type Task = Awaited<ReturnType<typeof prepare>>;
type Report = ReturnType<typeof taskReport>;

async function optimizeEpisodeBitrates(task: Task, progress: Progress, log: Log, report: Report,
  encoders: ReturnType<typeof createEncoderSelector>, offset = 0, total = task.files.length) {
  const { files, infos, output, work, manifest } = task;
  for (const [index, file] of files.entries()) {
    const info = infos[index];
    const numbered = task.manifest.mode === "split";
    const compliant = info.bitrate >= minimumBitrate && (!numbered || /\.mp4$/i.test(file.name));
    const base = numbered || task.upload ? `第${offset + index + 1}集` : path.parse(file.name).name;
    const name = base + (!numbered && compliant ? path.extname(file.name) : ".mp4");
    const target = path.join(output, name);
    const checks = { minimumBitrate, requireAudio: info.hasAudio };
    if (await reuseVideo(target, manifest.outputs![name], 0, info.duration, log, checks)) {
      report.stats.reused++;
      await progress(`已核验并跳过 ${offset + index + 1}/${total}`);
      continue;
    }
    await progress(`${compliant ? "码率合格，正在复制" : "正在优化码率"} ${offset + index + 1}/${total}`);
    const temporary = path.join(work, `${index + 1}.partial${path.extname(name)}`);
    await rm(temporary, { force: true });
    if (compliant) {
      await copyFile(file.path, temporary);
      try { await verifyVideo(temporary, info.duration, log, checks); }
      catch (error) { await rm(temporary, { force: true }); throw error; }
      report.stats.copied++;
    } else {
      const rendered = await encodeMinimumBitrate(file.path, temporary, 0, info.duration, log,
        () => progress(`码率不足，正在自动调整 ${offset + index + 1}/${total}`), {
          source: info, encoders,
          onEncoder: encoder => progress(`${encoderNames[encoder]} 优化码率 ${offset + index + 1}/${total}`),
        });
      report.record(rendered.encoder);
    }
    const hash = await fileHash(temporary);
    await rename(temporary, target);
    manifest.outputs![name] = { hash, start: 0, duration: info.duration };
    await task.save();
  }
}

function alignedTracks(infos: VideoInfo[]) {
  return infos.every(info => Math.abs(info.start) <= frameTolerance(info.rate)
    && (!info.hasAudio || (Math.abs(info.audioDuration - info.duration) <= frameTolerance(info.rate)
      && Math.abs(info.audioStart) <= frameTolerance(info.rate))));
}

async function mergeVideos(task: Awaited<ReturnType<typeof prepare>>, progress: Progress, log: Log) {
  const { files, infos, work, manifest } = task;
  const merged = path.join(work, "merged.mp4");
  const duration = infos.reduce((total, info) => total + info.duration, 0);
  const tolerance = Math.max(...infos.map(info => frameTolerance(info.rate)));
  const requireAudio = infos.some(info => info.hasAudio);
  const cached = await reuseVideo(merged, manifest.merges?.[work], 0, duration, log, { tolerance, requireAudio });
  if (cached) {
    log("合并结果就绪", { duration, reused: true });
    return { file: merged, info: cached };
  }
  await progress("正在合并视频");
  const list = path.join(work, "inputs.txt"), temporary = path.join(work, "merged.partial.mp4");
  const concat = () => ffmpeg(["-f", "concat", "-safe", "0", "-auto_convert", "1", "-i", list,
    "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", temporary], log);
  await rm(temporary, { force: true });
  let mergedInfo: VideoInfo | undefined;
  if (alignedTracks(infos) && infos.every(info => info.signature === infos[0].signature)) {
    try {
      await writeFile(list, concatList(files.map((file, index) => ({ path: file.path, duration: infos[index].duration }))));
      await concat();
      mergedInfo = await verifyVideo(temporary, duration, log, { tolerance, requireAudio });
    } catch (error) {
      log("无损合并校验失败，回退规范化合并", { error: String(error) });
      await rm(temporary, { force: true });
    }
  }
  const normalized: string[] = [];
  if (!mergedInfo) {
    // One encoder and parameter set avoids incompatible H.264 headers.
    const reference = referenceVideo(infos);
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
    mergedInfo = await verifyVideo(temporary, duration, log, { requireAudio: true, tolerance });
  }
  const hash = await fileHash(temporary);
  await rename(temporary, merged);
  // A replacement for a damaged merge invalidates its dependent outputs.
  // Certified direct cuts from this same job do not depend on the new merge.
  if (manifest.merges?.[work]) manifest.outputs = {};
  manifest.merges ??= {};
  manifest.merges[work] = { hash, start: 0, duration };
  await task.save();
  for (const file of normalized) await rm(file, { force: true });
  log("合并结果就绪", { duration, reused: false });
  return { file: merged, info: mergedInfo };
}

async function splitGroup(task: Task, plan: ReturnType<typeof segmentPlan>, offset: number, total: number,
  progress: Progress, log: Log, report: Report, encoders: ReturnType<typeof createEncoderSelector>) {
  const duration = plan.reduce((sum, part) => sum + part.duration, 0);
  // Finish existing merge-based jobs against their certified intermediate.
  const useDirect = !task.manifest.merges?.[task.work] && !existsSync(path.join(task.work, "merged.mp4"))
    && alignedTracks(task.infos);
  let direct = useDirect ? planDirectSplit(task.files, task.infos, plan, log) : undefined;
  let input = direct
    ? { file: path.join(task.work, "segment.txt"), info: direct.reference }
    : await mergeVideos(task, progress, log);
  log("分割方案", { direct: Boolean(direct), normalize: direct?.normalize, duration, count: plan.length });
  for (const [index, part] of plan.entries()) {
    const name = `第${offset + index + 1}集.mp4`, target = path.join(task.output, name);
    if (await reuseVideo(target, task.manifest.outputs![name], part.start, part.duration, log,
      { minimumBitrate, requireAudio: input.info.hasAudio })) {
      report.stats.reused++;
      await progress(`已核验并跳过 ${offset + index + 1}/${total}`);
      continue;
    }
    const position = `${offset + index + 1}/${total}`;
    await progress(`正在补充分离 ${position}`);
    const temporary = path.join(task.work, `第${offset + index + 1}集.partial.mp4`);
    const slice = await direct?.prepare(index, input.file);
    let copied = false;
    if (slice?.copy) {
      await progress(`正在无损分割 ${position}`);
      copied = await copySegment(input.file, temporary, part.duration, slice.frames, input.info.hasAudio, log);
    }
    if (copied) report.stats.copied++;
    else {
      const render = () => encodeMinimumBitrate(input.file, temporary, direct ? 0 : part.start, part.duration, log,
        () => progress(`码率不足，正在自动调整 ${position}`), {
          source: input.info, encoders, concat: Boolean(direct),
          ...(direct && { filtered: slice?.filtered, expectedFrames: slice?.frames }),
          onEncoder: encoder => progress(`${encoderNames[encoder]} 精确分割 ${position}`),
        });
      let rendered;
      try { rendered = await render(); }
      catch (error) {
        if (!direct || !(error instanceof DirectRenderError)) throw error;
        log("直接分割失败，改用兼容合并", { position, error: String(error) });
        direct = undefined;
        input = await mergeVideos(task, progress, log);
        rendered = await render();
      }
      report.record(rendered.encoder);
    }
    const hash = await fileHash(temporary);
    await rename(temporary, target);
    task.manifest.outputs![name] = { hash, start: part.start, duration: part.duration };
    await task.save();
  }
}

// A long episode is a boundary on both sides. Never borrow footage across it.
function episodeGroups(durations: number[], seconds: number, preserve = true) {
  const groups = [];
  for (let start = 0; start < durations.length;) {
    let end = start + 1;
    if (!preserve) end = durations.length;
    else if (durations[start] < seconds) {
      while (end < durations.length && durations[end] < seconds) end++;
    }
    const duration = durations.slice(start, end).reduce((sum, value) => sum + value, 0);
    const plan = preserve && end === start + 1 ? undefined : segmentPlan(duration, seconds);
    groups.push({ start, end, plan });
    start = end;
  }
  return groups;
}

const running = new Set<string>();
export async function separateVideos(directory: string, seconds: number, progress: Progress = () => {}, log: Log = (message, detail) => console.log("[video-separation]", message, detail ?? ""), options: ProcessingOptions = {}) {
  const key = path.resolve(directory);
  if (running.has(key)) throw new Error("该目录已有视频任务正在处理");
  running.add(key);
  try {
    const split = options.mergeAndSplit !== false;
    if (split) segmentPlan(1, seconds);
    const report = taskReport(log);
    const task = await prepare(directory, split ? seconds : 0, split ? "split" : "bitrate", progress, options);
    const encoders = createEncoderSelector(log);
    if (!split) {
      await optimizeEpisodeBitrates(task, progress, log, report, encoders);
      await task.checkSources();
      return report.finish("码率优化完成", task.output, task.files.length);
    }
    const groups = episodeGroups(task.infos.map(info => info.duration), seconds, task.manifest.preserve);
    const total = groups.reduce((sum, group) => sum + (group.plan?.length ?? 1), 0);
    let offset = 0;
    for (const { start, end, plan } of groups) {
      const group = { ...task, files: task.files.slice(start, end), infos: task.infos.slice(start, end) };
      if (plan) {
        if (groups.length > 1) {
          group.work = path.join(task.work, `group-${start + 1}`);
          await mkdir(group.work, { recursive: true });
        }
        await splitGroup(group, plan, offset, total, progress, log, report, encoders);
      } else {
        await optimizeEpisodeBitrates(group, progress, log, report, encoders, offset, total);
      }
      offset += plan?.length ?? 1;
    }
    await task.checkSources();
    // Remove obsolete generated episodes after all replacement outputs are verified.
    for (const name of await readdir(task.output)) {
      const match = /^第([1-9]\d*)集\.mp4$/.exec(name);
      if (match && Number(match[1]) > total) {
        await rm(path.join(task.output, name), { force: true });
        delete task.manifest.outputs![name];
      }
    }
    await task.save();
    return report.finish("任务完成", task.output, total);
  } finally { running.delete(key); }
}
