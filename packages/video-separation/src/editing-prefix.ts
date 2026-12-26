import { parallelMap } from "./parallel.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { concatList, referenceVideo } from "./direct-split.js";
import { createEncoderSelector, type Encoder } from "./encoder.js";
import {
  encodeMinimumBitrate, fileHash, loadManifest, pipelineRevision, probeVideo, reuseVideo,
  saveManifest, type Log, type Manifest, type VideoInfo,
} from "./pipeline.js";

type Episode = { index: number; file: string };
type Source = Episode & { info: VideoInfo; start: number; end: number; stamp: string };
type Clip = { path: string; inpoint: number; duration: number; info: VideoInfo };
type Progress = (message: string) => void | Promise<void>;

// A long single file can contain the whole series. Avoid hashing or decoding its tail.
async function stamp(file: string) {
  const s = await stat(file, { bigint: true });
  return [file, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("|");
}

async function selectSources(episodes: Episode[], required: number, progress: Progress) {
  const sources: Source[] = [];
  let end = 0;
  for (const [i, item] of episodes.entries()) {
    if (episodes[i + 1]?.index === item.index) throw new Error(`第 ${item.index} 集有多个视频，请先确认`);
    await progress(`正在读取第 ${item.index} 集时长，目标 ${required} 秒`);
    const initial = await stamp(item.file);
    const info = await probeVideo(item.file, required - end);
    const start = end;
    end += info.duration;
    sources.push({ ...item, info, start, end, stamp: initial });
    if (end >= required - 1e-6) return sources;
  }
  throw new Error(`视频总长只有 ${end.toFixed(2)} 秒，生成工作台视频至少需要 ${required} 秒，请补齐剧集`);
}

// Normalize only the intersecting ranges when tracks, sizes or clocks differ.
function filteredInputs(clips: Clip[], reference: VideoInfo) {
  const args: string[] = [], filters: string[] = [], pairs: string[] = [];
  const w = Math.ceil(reference.width / 2) * 2, h = Math.ceil(reference.height / 2) * 2;
  for (const [i, { path, inpoint, duration, info }] of clips.entries()) {
    if (inpoint > 1) args.push("-seek_timestamp", "1", "-ss", String(inpoint - 1));
    args.push("-threads:v", "2", "-err_detect", "explode", "-i", path);
    filters.push(`[${i}:v:0]trim=start=${inpoint}:duration=${duration},setpts=PTS-STARTPTS,` +
      `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
      `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v${i}]`);
    if (reference.hasAudio) {
      const sound = info.hasAudio
        ? `[${i}:a:0]atrim=start=${inpoint}:duration=${duration},asetpts=PTS-(${inpoint})/TB,` +
          "aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo,apad"
        : "anullsrc=r=48000:cl=stereo";
      filters.push(`${sound},atrim=duration=${duration}[a${i}]`);
    }
    pairs.push(`[v${i}]` + (reference.hasAudio ? `[a${i}]` : ""));
  }
  const audio = reference.hasAudio;
  filters.push(`${pairs.join("")}concat=n=${clips.length}:v=1:a=${Number(audio)}[joined]${audio ? "[a]" : ""}`);
  filters.push(`[joined]fps=${reference.rate},tpad=stop_mode=clone:stop_duration=0.1[v]`);
  return [...args, "-filter_complex", filters.join(";"), "-map", "[v]", ...(audio ? ["-map", "[a]"] : [])];
}

export async function renderPrefix(
  folder: string, episodes: Episode[], seconds: number, count: number, progress: Progress,
  concurrency: number, log: Log,
) {
  const sorted = [...episodes].sort((a, b) => a.index - b.index);
  const sources = await selectSources(sorted, seconds * count, progress);
  const infos = sources.map(s => s.info);
  const reference = { ...referenceVideo(infos), start: 0, hasAudio: infos.some(info => info.hasAudio) };
  const fingerprint = createHash("sha256").update(JSON.stringify(
    ["prefix-v1", seconds, count, sources.map(s => [s.index, s.stamp])],
  )).digest("hex");
  const dir = path.join(folder, `split-${seconds}s`);
  const records = path.join(dir, ".video-separation-manifest.json");
  const previous = await loadManifest(records)
    ?? await loadManifest(path.join(dir, ".video-separation-cache", "manifest.json"));
  const same = previous?.fingerprint === fingerprint && previous.revision === pipelineRevision;
  const manifest: Manifest = same ? previous : {
    fingerprint, revision: pipelineRevision, mode: "split", seconds, prefixCount: count, outputs: {},
  };
  manifest.outputs ??= {};
  if (!same && previous?.outputs) {
    // Keep ownership across interrupted migrations, but never reuse stale cuts.
    for (const [name, receipt] of Object.entries(previous.outputs))
      manifest.outputs[name] = { ...receipt, start: -1 };
  }
  const context = { dir, records, manifest, reference, seconds, log };
  const result = await renderBatch(context, sources, 0, count, progress, concurrency);
  async function remaining(report: Progress) {
    await report("读取剩余剧集");
    // The last prefix probe may have stopped early in a long MKV. Resolve its
    // full duration only after releasing the first four files to the caller.
    const rest = sorted.slice(sources.length - 1);
    const workers = Math.min(2, concurrency);
    const inputs = await parallelMap(rest, workers, async (item, i) => {
      if (rest[i + 1]?.index === item.index) throw new Error("第 " + item.index + " 集有多个视频，请先确认");
      const initial = i === 0 ? sources[sources.length - 1].stamp : await stamp(item.file);
      return { ...item, stamp: initial, info: await probeVideo(item.file) };
    });
    let total = sources[sources.length - 1].start;
    const tail = inputs.map(input => {
      const start = total;
      total += input.info.duration;
      return { ...input, start, end: total };
    });
    const frames = Math.round(total * reference.rate);
    let length = Math.floor(total / seconds);
    if (Math.round(length * seconds * reference.rate) < frames) length++;
    if (length <= count) return { outputs: [], reused: 0 };
    const tailReference = { ...reference, hasAudio: reference.hasAudio || tail.some(s => s.info.hasAudio) };
    const identity = createHash("sha256").update(JSON.stringify(
      [fingerprint, tail.map(s => [s.index, s.stamp])],
    )).digest("hex");
    if (manifest.tailFingerprint !== identity) {
      for (const receipt of Object.values(manifest.outputs!))
        if (receipt.start >= seconds * count) receipt.start = -1;
      manifest.tailFingerprint = identity;
    }
    return renderBatch({ ...context, reference: tailReference }, tail, count, length - count, report, workers);
  }
  return { ...result, remaining };
}

async function renderBatch(
  context: { dir: string; records: string; manifest: Manifest; reference: VideoInfo; seconds: number; log: Log },
  sources: Source[], offset: number, count: number, progress: Progress, concurrency: number,
) {
  const { dir, records, manifest, reference, seconds, log } = context;
  const rate = reference.rate;
  const outputs = Array.from({ length: count }, (_, i) => path.join(dir, "第" + (i + offset + 1) + "集.mp4"));
  for (const target of outputs) {
    const exists = await stat(target).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (!exists) continue;
    const old = manifest.outputs?.[path.basename(target)];
    if (!old || (old.start < 0 && old.hash !== await fileHash(target)))
      throw new Error(`切片目录存在同名文件，请先移走以免覆盖：${target}`);
  }
  const workers = Math.min(concurrency, count);
  const encoders = createEncoderSelector(log);
  const threads = Math.max(1, Math.floor(availableParallelism() / workers / (offset ? 2 : 1)));
  let selection: Promise<Encoder> | undefined;
  let completed = 0, reused = 0;
  let saving = Promise.resolve();
  await mkdir(dir, { recursive: true });
  await progress(`正在直接切片 0/${count}（${workers} 路并发）`);
  await parallelMap(outputs, workers, async (target, i) => {
    const name = path.basename(target);
    const start = (i + offset) * seconds;
    const duration = offset && i === count - 1 ? sources[sources.length - 1].end - start : seconds;
    const first = Math.round(start * rate), end = Math.round((start + duration) * rate);
    const expectedFrames = end - first;
    const checks = { expectedFrames, requireAudio: reference.hasAudio };
    if (await reuseVideo(target, manifest.outputs![name], start, duration, log, checks)) {
      reused++;
    } else {
      const clips: Clip[] = [];
      for (const source of sources) {
        const from = Math.max(first / rate, source.start);
        const until = Math.min(end / rate, source.end);
        if (until - from > 1e-6) clips.push({ path: source.file, info: source.info,
          inpoint: source.info.start + from - source.start, duration: until - from });
      }
      const direct = clips.every(({ info }) => info.signature === clips[0].info.signature
        && info.rate === rate && !info.rotated && info.width === reference.width && info.height === reference.height
        && info.hasAudio === reference.hasAudio && (!info.hasAudio || (Math.abs(info.audioStart) < 0.001
          && Math.abs(info.audioDuration - info.duration) < 0.05)));
      selection ??= encoders.choose(reference, seconds);
      await selection;
      const work = await mkdtemp(path.join(dir, ".cut-"));
      const temp = path.join(work, "part.mp4"), list = path.join(work, "clips.txt");
      const common = { encoders, expectedFrames, intermediateThreads: threads };
      try {
        const normalize = () => encodeMinimumBitrate(clips[0].path, temp, 0, duration, log, () => {}, {
          ...common, source: reference, filtered: filteredInputs(clips, reference),
        });
        if (direct) {
          const one = clips.length === 1;
          if (!one) await writeFile(list, concatList(clips));
          try {
            await encodeMinimumBitrate(one ? clips[0].path : list, temp,
              one ? clips[0].inpoint - clips[0].info.start : 0, duration, log, () => {}, {
                ...common, source: one ? clips[0].info : { ...clips[0].info, start: 0 }, concat: !one,
              });
          } catch (error) {
            log("直接切片失败，改用局部转码", { name, error: String(error) });
            await normalize();
          }
        } else await normalize();
        const hash = await fileHash(temp);
        await rename(temp, target);
        manifest.outputs![name] = { hash, start, duration };
        saving = saving.then(() => saveManifest(records, manifest));
        await saving;
      } finally {
        await rm(temp, { force: true });
        await rm(list, { force: true });
        await rmdir(work);
      }
    }
    await progress(`切片完成 ${++completed}/${count}（复用 ${reused} 段）`);
  });
  for (const source of sources) {
    if (source.stamp !== await stamp(source.file)) throw new Error("切片期间源视频已变化，请重新处理");
  }
  return { outputs, reused };
}
