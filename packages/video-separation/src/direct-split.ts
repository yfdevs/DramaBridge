import { execFile } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { resolveFfprobeExecutablePath } from "@dramabridge/media-assets";
import { ffmpeg, minimumBitrate, verifyVideo, type Log, type VideoInfo } from "./pipeline.js";

type Clip = { path: string; duration: number; inpoint?: number };
type Part = { start: number; duration: number };
type Slice = Clip & { source: number; firstFrame: number; endFrame: number };

export function referenceVideo(infos: VideoInfo[]) {
  const groups = new Map<string, { info: VideoInfo; count: number }>();
  for (const info of infos) {
    const key = `${info.width}x${info.height}@${info.rate}`;
    groups.set(key, { info, count: (groups.get(key)?.count ?? 0) + 1 });
  }
  return [...groups.values()].sort((a, b) => b.count - a.count)[0].info;
}

export function concatList(files: Clip[]) {
  return files.map(file => {
    if (/[\r\n]/.test(file.path)) throw new Error("视频路径含换行符，无法合并");
    const name = file.path.replace(/\\/g, "/").replace(/'/g, "'\\''");
    return `file '${name}'\n${file.inpoint ? `inpoint ${file.inpoint}\n` : ""}duration ${file.duration}`;
  }).join("\n");
}

type Packet = { pts_time?: string; flags?: string };
async function readPackets(file: string, intervals: string): Promise<Packet[]> {
  const { stdout } = await promisify(execFile)(resolveFfprobeExecutablePath(), [
    "-v", "error", "-select_streams", "v:0", "-read_intervals", intervals,
    "-show_entries", "packet=pts_time,flags", "-of", "json", file,
  ], { windowsHide: true, timeout: 30_000 });
  return JSON.parse(stdout).packets ?? [];
}

// Seek to the requested boundaries in the MP4 index instead of scanning GBs.
async function keyframes(file: string, cuts: Set<number>, { rate, start }: VideoInfo, log: Log) {
  const found = new Set<number>();
  const frames = [...cuts];
  try {
    for (let i = 0; i < frames.length; i += 256) {
      const intervals = frames.slice(i, i + 256).map(n => `${start + n / rate}%+#1`).join(",");
      for (const packet of await readPackets(file, intervals)) {
        const frame = (Number(packet.pts_time) - start) * rate;
        if (packet.flags?.includes("K") && Math.abs(frame - Math.round(frame)) < 0.001)
          found.add(Math.round(frame));
      }
    }
  } catch (error) {
    log("无法确定关键帧，改用精确转码", { file, error: String(error) });
  }
  return found;
}

// A segment must start on a keyframe, but it can end sooner than the next
// keyframe if the retained packets contain exactly the requested pictures.
// A future reference frame in place of a B-frame fails this check.
async function canEndHere(file: string, end: number, { rate, start }: VideoInfo, keys: Set<number>, log: Log) {
  if (keys.has(end)) return true;
  let previous = -1;
  for (const key of keys) if (key < end && key > previous) previous = key;
  const count = end - previous;
  if (previous < 0 || count > 512) return false;
  try {
    const packets = await readPackets(file, `${start + end / rate}%+#${count}`);
    if (packets.length !== count || !packets[0]?.flags?.includes("K")) return false;
    const pictures = new Set<number>();
    for (const packet of packets) {
      const frame = (Number(packet.pts_time) - start) * rate;
      const index = Math.round(frame);
      if (!Number.isFinite(frame) || Math.abs(frame - index) > 0.001 || index < previous || index >= end) return false;
      pictures.add(index);
    }
    return pictures.size === count;
  } catch (error) {
    log("无法确认分割末帧，改用精确转码", { file, error: String(error) });
    return false;
  }
}

// Different stream headers, sizes or audio sample rates cannot be concatenated
// as packets. Normalize only the overlapping clips inside the final encode.
function normalizedInputs(slices: Slice[], reference: VideoInfo) {
  const width = Math.ceil(reference.width / 2) * 2, height = Math.ceil(reference.height / 2) * 2;
  const args: string[] = [], filters: string[] = [], pairs: string[] = [];
  for (const [index, { path, inpoint = 0, duration }] of slices.entries()) {
    if (inpoint > 1) args.push("-ss", String(inpoint - 1));
    args.push("-err_detect", "explode", "-i", path);
    filters.push(
      `[${index}:v:0]trim=start=${inpoint}:duration=${duration},setpts=PTS-STARTPTS,` +
      `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v${index}]`,
      `[${index}:a:0]atrim=start=${inpoint}:duration=${duration},asetpts=PTS-(${inpoint})/TB,` +
      `aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo,apad,atrim=duration=${duration}[a${index}]`,
    );
    pairs.push(`[v${index}][a${index}]`);
  }
  filters.push(`${pairs.join("")}concat=n=${slices.length}:v=1:a=1[v][a]`);
  return [...args, "-filter_complex", filters.join(";"), "-map", "[v]", "-map", "[a]"];
}

// Build each output from only the source files that intersect its frame range.
// Keeping the inpoint on the concat demuxer preserves pre-roll for exact trims.
export function planDirectSplit(files: { path: string }[], infos: VideoInfo[], plan: Part[], log: Log) {
  const { rate } = infos[0];
  if (!infos.every((info, i) => info.constantRate && info.rate === rate && !info.rotated
    && (info.start === 0 || (info.start > 0 && info.hasAudio)) && info.audioStart === 0
    && /\.(?:mp4|mov|m4v)$/i.test(files[i].path))) return;
  const normalize = infos.some(info => info.signature !== infos[0].signature);
  if (normalize && infos.some(info => !info.hasAudio)) return;
  // The concat inpoint consumes the original track offset. Each virtual input
  // has a zero-based video clock, including MP4s with AAC encoder delay.
  const reference = { ...(normalize ? referenceVideo(infos) : infos[0]), start: 0 };

  const cuts = infos.map(() => new Set<number>());
  let source = 0, base = 0;
  const parts = plan.map(part => {
    const slices: Slice[] = [];
    const start = Math.round(part.start * rate);
    const end = Math.round((part.start + part.duration) * rate);
    while (base < end && source < files.length) {
      const info = infos[source];
      const firstFrame = Math.max(0, start - base), endFrame = Math.min(info.frames, end - base);
      if (firstFrame > 0) cuts[source].add(firstFrame);
      if (endFrame < info.frames) cuts[source].add(endFrame);
      slices.push({ source, path: files[source].path, firstFrame, endFrame,
        inpoint: info.start + firstFrame / rate, duration: (endFrame - firstFrame) / rate });
      if (endFrame < info.frames) break;
      base += info.frames;
      source++;
    }
    return { slices, frames: end - start };
  });
  if (source !== files.length || parts.some(part => !part.slices.length)) return;
  // Bound the number of live decoders and keep the Windows command line short.
  if (normalize && parts.some(part => part.slices.length > 6)) return;
  const keys = new Map<number, Set<number>>();
  async function canCopy(slices: Slice[]) {
    if (slices.some(({ source }) => {
      const info = infos[source];
      return info.codec !== "h264" || info.pixelFormat !== "yuv420p" || info.bitrate < minimumBitrate
        || (info.hasAudio && info.audioCodec !== "aac");
    })) return false;
    for (const { source, firstFrame, endFrame } of slices) {
      const info = infos[source];
      if (!keys.has(source)) keys.set(source, await keyframes(files[source].path, cuts[source], info, log));
      const known = keys.get(source)!;
      if (firstFrame && !known.has(firstFrame)) return false;
      if (endFrame < info.frames && !await canEndHere(files[source].path, endFrame, info, known, log)) return false;
    }
    return true;
  }
  return {
    reference, normalize,
    async prepare(index: number, list: string) {
      const { slices, frames } = parts[index];
      if (normalize) return { frames, copy: false, filtered: normalizedInputs(slices, reference) };
      await writeFile(list, concatList(slices));
      return { frames, copy: await canCopy(slices) };
    },
  };
}

export async function copySegment(list: string, output: string, duration: number, frames: number, requireAudio: boolean, log: Log) {
  await rm(output, { force: true });
  try {
    // -t alone can include packets from the next GOP when DTS precedes PTS.
    await ffmpeg(["-copyts", "-f", "concat", "-safe", "0", "-auto_convert", "1", "-i", list,
      "-map", "0:v:0", "-map", "0:a:0?", "-t", String(duration), "-frames:v", String(frames),
      "-c", "copy", "-movflags", "+faststart", output], log);
    await verifyVideo(output, duration, log, { minimumBitrate, requireAudio, expectedFrames: frames });
    log("关键帧直切完成", { output, frames, duration });
    return true;
  } catch (error) {
    log("直切校验未通过，改用精确转码", { output, error: String(error) });
    await rm(output, { force: true });
    return false;
  }
}
