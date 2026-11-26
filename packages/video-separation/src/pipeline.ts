import { createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { resolveFfmpegExecutablePath, resolveFfprobeExecutablePath } from "@dramabridge/media-assets";

export type Log = (message: string, details?: Record<string, unknown>) => void;
export const minimumBitrate = 4_000_000;
export const pipelineRevision = 2;
export type Receipt = { hash: string; start: number; duration: number };
export type Manifest = {
  fingerprint: string;
  sourceHash?: string;
  revision?: number;
  seconds?: number;
  mode?: "split" | "bitrate";
  merged?: Receipt;
  outputs?: Record<string, Receipt>;
};

export async function fileHash(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function loadManifest(file: string): Promise<Manifest | undefined> {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    if (!value || typeof value.fingerprint !== "string") throw new Error("无效记录");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(`续跑记录损坏，请检查输出目录：${file}`, { cause: error });
  }
}

export async function saveManifest(file: string, manifest: Manifest) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(manifest));
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

export async function ffmpeg(args: string[], log: Log) {
  const started = Date.now();
  log("FFmpeg 开始", { executable: resolveFfmpegExecutablePath(), args });
  return new Promise<number>((resolve, reject) => {
    const child = spawn(resolveFfmpegExecutablePath(), ["-hide_banner", "-nostdin", "-progress", "pipe:1", "-stats_period", "5", "-n", ...args], { windowsHide: true });
    let diagnostic = "", buffer = "", frames = 0;
    let metrics: Record<string, string> = {};
    child.stdout.on("data", chunk => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/); buffer = lines.pop() || "";
      for (const line of lines) {
        const separator = line.indexOf("=");
        if (separator < 0) continue;
        const key = line.slice(0, separator), value = line.slice(separator + 1);
        metrics[key] = value;
        if (key === "frame") frames = Number(value) || frames;
        if (key === "progress") {
          log("FFmpeg 进度", { output: args[args.length - 1], elapsedSeconds: (Date.now() - started) / 1000, ...metrics });
          metrics = {};
        }
      }
    });
    child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-6000); });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      log("FFmpeg 结束", { output: args[args.length - 1], exitCode: code, elapsedSeconds: (Date.now() - started) / 1000, ...(code === 0 ? {} : { error: diagnostic, signal }) });
      if (code === 0) resolve(frames);
      else reject(new Error(`视频处理失败（${code ?? signal}）：${diagnostic}`));
    });
  });
}

type Stream = {
  codec_type?: string; codec_name?: string; width?: number; height?: number;
  pix_fmt?: string; profile?: string; level?: number; extradata_hash?: string;
  r_frame_rate?: string; avg_frame_rate?: string; time_base?: string; sample_aspect_ratio?: string;
  sample_rate?: string; channels?: number; channel_layout?: string;
  duration?: string; duration_ts?: number; start_time?: string; bit_rate?: string;
  disposition?: { attached_pic?: number };
};
const ratio = (value?: string) => {
  const [a, b = "1"] = (value ?? "0").split("/");
  return Number(a) / Number(b);
};
export type VideoInfo = {
  duration: number; bitrate: number; rate: number; width: number; height: number;
  hasAudio: boolean; audioDuration: number; start: number; audioStart: number; signature: string;
};

// Matroska and some other containers omit stream.duration. Read video packet
// timestamps incrementally instead of substituting the audio/container duration.
async function packetDuration(file: string, rate: number) {
  const child = spawn(resolveFfprobeExecutablePath(), ["-v", "error", "-select_streams", "v:0", "-show_packets", "-show_entries", "packet=pts_time,duration_time", "-of", "compact=p=0:nk=0", file], { windowsHide: true });
  let first = Infinity, end = -Infinity, error = "";
  const finished = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error(error)));
  });
  // Attach the rejection handler before consuming stdout.
  void finished.catch(() => {});
  child.stderr.on("data", chunk => { error = (error + chunk.toString()).slice(-2000); });
  for await (const line of createInterface({ input: child.stdout })) {
    const pts = Number(/(?:^|\|)pts_time=([^|]+)/.exec(line)?.[1]);
    const duration = Number(/(?:^|\|)duration_time=([^|]+)/.exec(line)?.[1]);
    if (!Number.isFinite(pts)) continue;
    first = Math.min(first, pts);
    end = Math.max(end, pts + (duration > 0 ? duration : 1 / rate));
  }
  await finished;
  return end - first;
}

export async function probeVideo(file: string): Promise<VideoInfo> {
  const { stdout } = await promisify(execFile)(resolveFfprobeExecutablePath(), ["-v", "error", "-show_streams", "-show_data_hash", "sha256", "-of", "json", file], { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  const streams = JSON.parse(stdout).streams as Stream[];
  const video = streams.find(stream => stream.codec_type === "video" && !stream.disposition?.attached_pic);
  const audio = streams.find(stream => stream.codec_type === "audio");
  if (!video?.width || !video.height) throw new Error(`无法读取视频规格：${file}`);
  const start = Number(video.start_time) || 0;
  // MP4 edit lists can include a nonzero offset in duration/average rate.
  // Packet timestamps distinguish actual picture length from that leading gap.
  const rate = (start ? ratio(video.r_frame_rate) : ratio(video.avg_frame_rate)) || ratio(video.r_frame_rate) || 25;
  const declared = Number(video.duration) || Number(video.duration_ts) * ratio(video.time_base);
  const duration = declared > 0 && !start ? declared : await packetDuration(file, rate);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`视频时长无效：${file}`);
  const signature = JSON.stringify([video, audio].map(stream => stream && [
    stream.codec_type, stream.codec_name, stream.width, stream.height, stream.pix_fmt,
    stream.profile, stream.level, stream.extradata_hash, stream.r_frame_rate, stream.time_base,
    stream.sample_aspect_ratio, stream.sample_rate, stream.channels, stream.channel_layout,
  ]));
  return { duration, rate, width: video.width, height: video.height,
    bitrate: Number(video.bit_rate) || 0, hasAudio: Boolean(audio),
    audioDuration: Number(audio?.duration) || 0, start,
    audioStart: Number(audio?.start_time) || 0, signature };
}

export const frameTolerance = (rate: number) => 1 / rate + 0.005;

export async function verifyVideo(file: string, expectedDuration: number, log: Log, options: { minimumBitrate?: number; requireAudio?: boolean; tolerance?: number } = {}) {
  const info = await probeVideo(file);
  const tolerance = options.tolerance ?? frameTolerance(info.rate);
  if (Math.abs(info.duration - expectedDuration) > tolerance)
    throw new Error(`视频时长校验失败：实测 ${info.duration.toFixed(3)} 秒，应为 ${expectedDuration.toFixed(3)} 秒`);
  if (options.requireAudio && !info.hasAudio) throw new Error("视频缺少音频轨道");
  if (info.bitrate < (options.minimumBitrate ?? 0)) throw new Error(`视频码率不足：实测 ${(info.bitrate / 1_000_000).toFixed(3)} Mbps`);
  const frames = await ffmpeg(["-v", "error", "-xerror", "-err_detect", "explode", "-i", file, "-map", "0:v:0", "-map", "0:a:0?", "-f", "null", "-"], log);
  if (frames < 1) throw new Error("完整解码校验失败：视频没有有效画面");
  return info;
}

export async function reuseVideo(file: string, receipt: Receipt | undefined, start: number, duration: number, log: Log, options: Parameters<typeof verifyVideo>[3] = {}) {
  if (!receipt || receipt.start !== start || Math.abs(receipt.duration - duration) > 0.000001) return false;
  try {
    if (await fileHash(file) !== receipt.hash) return false;
    await verifyVideo(file, duration, log, options);
    return true;
  } catch (error) {
    log("缓存校验未通过，重新生成", { file, error: String(error) });
    return false;
  }
}

export async function encodeMinimumBitrate(input: string, output: string, start: number, duration: number, log: Log, onRetry: () => void | Promise<void>, tolerance?: number) {
  let target = 4500;
  const source = await probeVideo(input);
  const timestamp = source.start + start;
  // Seeking inside an MP4 edit-list offset is not reliable across demuxers.
  // Decode/trim that uncommon case; ordinary zero-based merges keep fast seeking.
  const inputArgs = source.start ? ["-copyts", "-i", input]
    : ["-copyts", "-seek_timestamp", "1", "-ss", String(start), "-i", input];
  const trimVideo = source.start ? `trim=start=${timestamp}:duration=${duration},` : "";
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      await rm(output, { force: true });
      await ffmpeg([...inputArgs, "-t", String(duration),
        "-map", "0:v:0", "-map", "0:a:0?",
        "-vf", `${trimVideo}setpts=PTS-STARTPTS,pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p`,
        "-c:v", "libx264", "-preset", "veryfast", "-b:v", `${target}k`, "-minrate", `${target}k`, "-maxrate", `${target}k`, "-bufsize", `${target}k`,
        // VBR HRD is valid in MP4. Filler and a full initial buffer also cover single-frame/static clips.
        "-x264-params", "nal-hrd=vbr:filler=1:vbv-init=1",
        "-c:a", "aac", "-b:a", "128k", "-af", `atrim=start=${timestamp},asetpts=PTS-(${timestamp})/TB,aresample=async=1:first_pts=0,apad,atrim=duration=${duration}`,
        "-movflags", "+faststart", output], log);
      const info = await probeVideo(output);
      log("成品码率校验", { output, attempt: attempt + 1, targetKbps: target, bitrate: info.bitrate, minimum: minimumBitrate });
      if (info.bitrate >= minimumBitrate) {
        return await verifyVideo(output, duration, log, { minimumBitrate, tolerance, requireAudio: source.hasAudio });
      }
      if (attempt === 2) throw new Error(`自动调整 3 次后视频码率仍不足 4 Mbps（实测 ${(info.bitrate / 1_000_000).toFixed(3)} Mbps），未发布该文件`);
      target = Math.min(64_000, Math.ceil(target * Math.max(1.35, minimumBitrate / Math.max(info.bitrate, 100_000) * 1.15)));
      await onRetry();
    }
  } catch (error) {
    await rm(output, { force: true });
    throw error;
  }
  throw new Error("视频转码未完成");
}

