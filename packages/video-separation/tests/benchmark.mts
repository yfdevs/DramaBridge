// Run from the repository root so the desktop build's FFmpeg lookup is used.
// node --import tsx --conditions=development packages/video-separation/tests/benchmark.mts 56
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { separateVideos } from "../src/index.js";
// Exercise arbitrary timeline cuts independently of the episode preservation policy.
const splitTimeline: typeof separateVideos = (dir, seconds, progress, log, options) =>
  separateVideos(dir, seconds, progress, log, { ...options, preserveEpisodes: false });
import { minimumBitrate, probeVideo } from "../src/pipeline.js";

const episodes = Number(process.argv[2] ?? 1);
if (!Number.isSafeInteger(episodes) || episodes < 1) throw new Error("请指定正整数集数");
const cache = fileURLToPath(new URL("../../../.cache/", import.meta.url));
await mkdir(cache, { recursive: true });
const disk = await statfs(cache);
if (disk.bavail * disk.bsize < 400_000_000 * episodes) throw new Error("剩余空间不足以安全完成本次测试");
const root = await mkdtemp(path.join(cache, "video-separation-bench-"));
try {
  const source = path.join(root, "合成片源");
  await mkdir(source);
  const first = path.join(source, "第1集.mp4");
  const ffmpeg = resolveFfmpegExecutablePath();
  console.log("正在生成测试视频，生成时间不计入处理耗时", { ffmpeg, episodes });
  execFileSync(ffmpeg, [
    "-nostdin", "-v", "error", "-n",
    "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=120",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=120",
    "-c:v", "libx264", "-preset", "veryfast", "-g", "60", "-keyint_min", "60", "-sc_threshold", "0",
    "-b:v", "8000k", "-minrate", "8000k", "-maxrate", "8000k", "-bufsize", "8000k",
    "-x264-params", "nal-hrd=vbr:filler=1:vbv-init=1", "-c:a", "aac", "-b:a", "128k", "-ac", "2",
    "-movflags", "+faststart", first,
  ], { windowsHide: true });
  for (let i = 2; i <= episodes; i++) await copyFile(first, path.join(source, `第${i}集.mp4`));
  const inputBytes = (await stat(first)).size * episodes;
  const encoders = new Set<string>();
  const started = performance.now();
  const { output, count, stats } = await splitTimeline(source, 45, message => {
    if (/精确分割|无损分割/.test(message)) console.log(message);
  }, (message, details) => {
    if (message === "成品码率校验" && typeof details?.encoder === "string")
      encoders.add(`${details.nvdec ? "NVDEC + " : ""}${details.encoder}`);
    if (message === "任务完成" || message.includes("改用")) console.log(message, details);
  });
  const elapsedSeconds = (performance.now() - started) / 1000;
  assert.equal(count, Math.floor(episodes * 120 / 45));
  assert.equal(stats.reused, 0);
  assert.equal(stats.copied + Object.values(stats.encoded).reduce((sum, n) => sum + n, 0), count);
  let frames = 0, outputBytes = 0, minBitrate = Infinity;
  for (let i = 1; i <= count; i++) {
    const file = path.join(output, `第${i}集.mp4`);
    const info = await probeVideo(file);
    const duration = i === count ? episodes * 120 - 45 * (i - 1) : 45;
    assert.equal(info.frames, duration * 30);
    assert.equal(info.duration, duration);
    assert.equal(info.codec, "h264");
    assert.equal(info.audioCodec, "aac");
    assert.ok(Math.abs(info.audioDuration - duration) <= 1 / 30 + 0.005);
    assert.ok(info.bitrate >= minimumBitrate);
    frames += info.frames;
    outputBytes += (await stat(file)).size;
    minBitrate = Math.min(minBitrate, info.bitrate);
  }
  assert.equal(frames, episodes * 3600);
  console.log("逐集复查通过", { inputBytes, outputBytes, count, frames, minBitrate, encoders: [...encoders], elapsedSeconds });
} finally {
  assert.equal(path.dirname(root), path.resolve(cache));
  assert.ok(path.basename(root).startsWith("video-separation-bench-"));
  await rm(root, { recursive: true, force: true });
}
