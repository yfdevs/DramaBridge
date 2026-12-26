import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { segmentPlan, separateVideos, splitEditingPrefix, splitEditingSeries, splitForEditing } from "../src/index.js";
import { encodeMinimumBitrate, probeVideo, verifyVideo } from "../src/pipeline.js";
import { createEncoderSelector, type EncoderSelector } from "../src/encoder.js";

// Exercise arbitrary timeline cuts independently of the episode preservation policy.
const splitTimeline: typeof separateVideos = (dir, seconds, progress, log, options) =>
  separateVideos(dir, seconds, progress, log, { ...options, preserveEpisodes: false });

const quiet = () => {};
function ffmpeg(args: string[]) {
  return execFileSync(resolveFfmpegExecutablePath(), ["-hide_banner", "-v", "error", "-nostdin", ...args], { windowsHide: true, timeout: 60_000 });
}
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "separation-stability-"));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("separation-stability-"));
    await rm(root, { recursive: true, force: true });
  });
  const source = path.join(root, "测试剧");
  await mkdir(source);
  return { root, source };
}
function color(file: string, duration: number, value = "red", size = "160x240", rate = 25, audioDuration?: number) {
  ffmpeg(["-f", "lavfi", "-i", `color=c=${value}:s=${size}:r=${rate}:duration=${duration}`,
    ...(audioDuration === undefined ? [] : ["-f", "lavfi", "-i", `sine=duration=${audioDuration}:sample_rate=48000`]),
    "-c:v", "libx264", ...(audioDuration === undefined ? [] : ["-c:a", "aac"]), file]);
}
const episode = (directory: string, index = 1) => path.join(directory, `第${index}集.mp4`);

test("studio reads three sources, skips the remaining files and resumes four precise cuts", async t => {
  const { source } = await fixture(t);
  const files = [1, 2, 3, 4].map(index => ({ index, file: episode(source, index) }));
  for (const [i, shade] of ["red", "blue", "green"].entries())
    color(files[i].file, 90, shade, "96x128", 30, 90);
  const split = (progress = (_: string) => {}) => splitEditingPrefix(source, files, 61, 4, progress, 2,
    (_, details) => assert.doesNotMatch(JSON.stringify(details ?? {}), /merged[.]mp4|第4集[.]mp4".*concat/));
  await assert.rejects(split(m => { if (m.startsWith("切片完成 1/")) throw new Error("stop"); }), /stop/);
  const result = await split();
  assert.ok(result.reused >= 1);
  assert.equal(result.outputs.length, 4);
  for (const file of result.outputs) {
    const info = await probeVideo(file);
    assert.equal(info.frames, 1830);
    assert.equal(info.duration, 61);
    assert.ok(Math.abs(info.audioDuration - 61) < 0.04);
  }
  const middle = frameHashes(result.outputs[1]);
  assert.equal(middle[0], middle[869]);
  assert.notEqual(middle[869], middle[870]);
  assert.equal(middle[870], middle.at(-1));
  assert.equal((await split()).reused, 4);
  await writeFile(result.outputs[2], "broken");
  assert.equal((await split()).reused, 3);
  assert.equal((await readdir(path.dirname(result.outputs[0]))).length, 5);
  // A previous prefix-only run can be extended without encoding the four cuts again.
  const series = await splitEditingSeries(source, files.slice(0, 3), 61, 4, quiet, quiet);
  assert.equal(series.reused, 4);
  const tail = await series.background!;
  assert.equal(tail.outputs.length, 1);
  const last = await probeVideo(tail.outputs[0]);
  assert.equal(last.duration, 26);
  assert.equal(last.frames, 780);
  assert.ok(Math.abs(last.audioDuration - 26) < 0.04);
});

test("studio can resume migration from old full cuts without touching later episodes", async t => {
  const { source } = await fixture(t);
  const files = [{ index: 1, file: episode(source, 1) }];
  color(files[0].file, 10);
  const old = await splitForEditing(source, files, 2, quiet, 1);
  const last = await readFile(old.outputs[4]);
  await assert.rejects(splitEditingPrefix(source, files, 2, 4, message => {
    if (message.startsWith("切片完成 1/")) throw new Error("stop");
  }, 1), /stop/);
  const result = await splitEditingPrefix(source, files, 2, 4, quiet);
  assert.equal(result.reused, 1);
  assert.deepEqual(result.outputs, old.outputs.slice(0, 4));
  assert.deepEqual(await readFile(old.outputs[4]), last);
});

test("studio bounds packet scans when a long source has no stream duration", async t => {
  const { source } = await fixture(t);
  const file = path.join(source, "第1集.mkv");
  color(file, 20);
  const prefix = await probeVideo(file, 8);
  assert.ok(prefix.duration >= 8 && prefix.duration < 11);
  assert.equal((await probeVideo(file)).duration, 20);
  const result = await splitEditingPrefix(source, [{ index: 1, file }], 2, 4, quiet);
  assert.equal((await probeVideo(result.outputs[3])).frames, 50);
});

test("studio releases four cuts before later files are read and resumes the independent tail", async t => {
  const { source } = await fixture(t);
  const files = [1, 2].map(index => ({ index, file: episode(source, index) }));
  color(files[0].file, 9, "red");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const start = (report = async (_: string) => {}) => splitEditingSeries(source, files, 2, 4, quiet, report);
  const first = await start(() => gate);
  assert.equal(first.outputs.length, 4);
  try {
    await assert.rejects(start(), /已有视频任务/);
    for (const file of first.outputs) await access(file);
    color(files[1].file, 4, "blue");
  } finally {
    release();
  }
  const tail = await first.background!;
  assert.deepEqual(tail.outputs, [5, 6, 7].map(i => episode(path.join(source, "split-2s"), i)));
  assert.deepEqual(await Promise.all(tail.outputs.map(async file => (await probeVideo(file)).frames)), [50, 50, 25]);
  const join = frameHashes(tail.outputs[0]);
  assert.notEqual(join[24], join[25]);
  const again = await start();
  assert.equal(again.reused, 4);
  assert.equal((await again.background!).reused, 3);
  await writeFile(tail.outputs[1], "broken");
  assert.equal((await (await start()).background!).reused, 2);
  await rm(files[1].file);
  color(files[1].file, 4, "green");
  const changed = await start();
  assert.equal(changed.reused, 4);
  assert.equal((await changed.background!).reused, 0);
});

test("background cuts include the unscanned end of a single long file", async t => {
  const { source } = await fixture(t);
  const file = path.join(source, "第1集.mkv");
  color(file, 12);
  const series = await splitEditingSeries(source, [{ index: 1, file }], 2, 4, quiet, quiet);
  assert.equal((await series.background!).outputs.length, 2);
});

test("studio validates only the required prefix, including short and mixed tracks", async t => {
  const { source } = await fixture(t);
  const files = [1, 2].map(index => ({ index, file: episode(source, index) }));
  color(files[0].file, 3, "red", "96x128", 25);
  color(files[1].file, 6, "blue", "128x160", 30, 6);
  await assert.rejects(splitEditingPrefix(source, files, 61, 4, quiet), /244/);
  await assert.rejects(splitEditingPrefix(source, [...files, files[0]], 2, 4, quiet), /多个视频/);
  const result = await splitEditingPrefix(source, files, 2, 4, quiet);
  for (const file of result.outputs) {
    const info = await probeVideo(file);
    assert.equal(info.frames, 50);
    assert.ok(info.hasAudio);
  }
});

test("61 second editing cuts keep the total frame count at fractional fps", async t => {
  const { source } = await fixture(t);
  const episodes = [1, 2].map(index => ({ index, file: episode(source, index) }));
  for (const { file } of episodes)
    ffmpeg(["-f", "lavfi", "-i", "color=s=96x96:r=30000/1001:d=64", "-c:v", "libx264", file]);
  const { outputs } = await splitForEditing(source, episodes, 61, quiet, 2);
  const dir = path.join(source, "split-61s");
  assert.deepEqual(outputs, [1, 2, 3].map(index => episode(dir, index)));
  assert.deepEqual((await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory()), []);
  const frames = await Promise.all(outputs.map(async file => (await probeVideo(file)).frames));
  assert.equal(frames.length, 3);
  const inputs = await Promise.all(episodes.map(async ({ file }) => (await probeVideo(file)).frames));
  assert.equal(frames.reduce((a, b) => a + b), inputs.reduce((a, b) => a + b));
  assert.equal(frames[0], Math.round(61 * 30000 / 1001));
});

test("flat editing output protects existing files without receipts", async t => {
  const { source } = await fixture(t);
  const dir = path.join(source, "split-61s");
  await mkdir(dir);
  await writeFile(episode(dir), "user video");
  color(episode(source), 1);
  await assert.rejects(splitForEditing(source, [{ index: 1, file: episode(source) }], 61, quiet), /同名文件/);
  assert.equal(await readFile(episode(dir), "utf8"), "user video");
});

test("single input skips merge and removes temporary files even on interruption", async t => {
  const { source } = await fixture(t);
  const file = episode(source);
  color(file, 4);
  const split = (interrupt: boolean) => splitForEditing(source, [{ index: 1, file }], 2, message => {
    assert.notEqual(message, "正在合并视频");
    if (interrupt && message.startsWith("正在切片 1/")) throw new Error("stop");
  }, 1);
  const { outputs } = await split(false);
  const cache = path.join(path.dirname(outputs[0]), ".video-separation-cache");
  await rm(outputs[0]);
  await assert.rejects(split(true), /stop/);
  await assert.rejects(access(cache), { code: "ENOENT" });
  assert.equal((await split(false)).reused, 2);
  await mkdir(cache);
  await writeFile(path.join(cache, "merged.mp4"), "old");
  await writeFile(path.join(cache, "keep.txt"), "user file");
  await split(false);
  await assert.rejects(access(path.join(cache, "merged.mp4")), { code: "ENOENT" });
  assert.equal(await readFile(path.join(cache, "keep.txt"), "utf8"), "user file");
  await access(file);
});

test("parallel normalization preserves the source order across mixed sizes", async t => {
  const { source } = await fixture(t);
  const episodes = [1, 2, 3, 4].map(index => ({ index, file: episode(source, index) }));
  for (const { index, file } of episodes)
    color(file, 1, index < 3 ? "red" : "blue", index % 2 ? "240x320" : "120x160");
  const messages: string[] = [];
  const { outputs } = await splitForEditing(source, episodes, 4, m => { messages.push(m); }, 4);
  assert.equal(outputs.length, 1);
  assert.ok(messages.some(m => m.includes("4 路") && m.includes("合并")));
  const frames = frameHashes(outputs[0]);
  assert.equal(frames.length, 100);
  assert.equal(frames[0], frames[49]);
  assert.notEqual(frames[49], frames[50]);
  assert.equal(frames[50], frames[99]);
});

test("editing merges before parallel cuts, keeps remainder and reuses verified segments", async t => {
  const { source } = await fixture(t);
  const episodes = [1, 2].map(index => ({ index, file: episode(source, index) }));
  color(episodes[0].file, 3, "red");
  color(episodes[1].file, 6, "blue");
  const messages: string[] = [];
  const split = () => splitForEditing(source, episodes, 2, message => { messages.push(message); }, 3);
  const first = await split();
  const cache = path.join(path.dirname(first.outputs[0]), ".video-separation-cache");
  await assert.rejects(access(cache), { code: "ENOENT" });
  assert.ok(messages.includes("正在合并视频"));
  assert.deepEqual(await Promise.all(first.outputs.map(async file => (await probeVideo(file)).duration)),
    [2, 2, 2, 2, 1]);
  const middle = frameHashes(first.outputs[1]);
  assert.equal(middle.length, 50);
  assert.equal(middle[24], middle[0]);
  assert.notEqual(middle[24], middle[25]);
  assert.equal(middle[25], middle[49]);
  messages.length = 0;
  assert.equal((await split()).reused, 5);
  assert.ok(!messages.includes("正在合并视频"));
  await assert.rejects(access(cache), { code: "ENOENT" });
  await writeFile(first.outputs[1], "damaged");
  assert.equal((await split()).reused, 4);
  await assert.rejects(access(cache), { code: "ENOENT" });
  assert.deepEqual(frameHashes(first.outputs[1]), middle);
});

function highBitrate(file: string, picture: string, duration: number, gop: number, frequency = 440, bFrames = 3) {
  ffmpeg(["-f", "lavfi", "-i", picture, "-f", "lavfi", "-i", `sine=frequency=${frequency}:duration=${duration}:sample_rate=48000`,
    "-c:v", "libx264", "-g", String(gop), "-sc_threshold", "0", "-bf", String(bFrames), "-b:v", "5000k", "-maxrate", "5000k",
    "-minrate", "5000k", "-bufsize", "5000k", "-x264-params", "nal-hrd=vbr:filler=1:vbv-init=1", "-c:a", "aac", file]);
}

function frameHashes(file: string) {
  return ffmpeg(["-i", file, "-map", "0:v:0", "-f", "framemd5", "pipe:1"]).toString()
    .split(/\r?\n/).filter(row => row.startsWith("0,")).map(row => row.split(",").at(-1)!.trim());
}

function tone(file: string, start: number) {
  const pcm = ffmpeg(["-ss", String(start), "-i", file, "-t", "0.2", "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"]);
  let rises = 0;
  for (let offset = 4; offset < pcm.length; offset += 4) {
    if (pcm.readFloatLE(offset - 4) < 0 && pcm.readFloatLE(offset) >= 0) rises++;
  }
  return rises / 0.2;
}

test("preserve complete episodes and isolated shorts, cut only adjacent shorts in order", async t => {
  const { source, root } = await fixture(t);
  highBitrate(episode(source), "testsrc2=s=160x240:r=25:d=5", 5, 25);
  for (const [i, d] of [1.6, 1.6, 1.6, 2, 1, 3, 0.6, 0.6].entries()) color(episode(source, i + 2), d);
  const result = await separateVideos(source, 2, quiet, quiet);
  assert.equal(result.count, 7);
  assert.deepEqual(await readFile(episode(result.output)), await readFile(episode(source)));
  for (const [i, d] of [5, 2, 2.8, 2, 1, 3, 1.2].entries())
    await verifyVideo(episode(result.output, i + 1), d, quiet, { minimumBitrate: 4_000_000 });
  assert.equal((await separateVideos(source, 2, quiet, quiet)).stats.reused, 7);
  const upload = { cacheRoot: path.join(root, "cache"), episodes: [1, 2, 3].map(index => ({ index, file: episode(source, index) })) };
  const processed = await separateVideos(source, 2, quiet, quiet, { upload });
  assert.equal(processed.count, 2);
  await verifyVideo(episode(processed.output, 2), 3.2, quiet);
  assert.equal((await separateVideos(source, 2, quiet, quiet, { upload })).stats.reused, 2);
})

test("aligned high-bitrate cuts preserve every B-frame across joins and fold in the tail without a merged file", async t => {
  const { root } = await fixture(t);
  const source = path.join(root, "片源 ' A");
  await mkdir(source);
  highBitrate(episode(source), "testsrc2=s=160x240:r=25:d=3", 3, 25);
  highBitrate(episode(source, 2), "testsrc2=s=160x240:r=25:d=4,hflip", 4, 25, 880);
  const logs: string[] = [];
  const result = await splitTimeline(source, 2, quiet, message => { logs.push(message); });
  assert.equal(result.count, 3);
  assert.deepEqual(result.stats, { copied: 3, reused: 0, encoded: {} });
  assert.equal(logs.filter(message => message === "关键帧直切完成").length, 3, logs.join(", "));
  assert.ok(!logs.includes("成品码率校验"), "no encoder should run");
  await assert.rejects(access(path.join(result.output, ".video-separation-cache", "merged.mp4")));
  const actual = [1, 2, 3].map(i => frameHashes(episode(result.output, i)));
  assert.deepEqual(actual.map(frames => frames.length), [50, 50, 75]);
  assert.deepEqual(actual.flat(), [...frameHashes(episode(source)), ...frameHashes(episode(source, 2))]);
  assert.ok(Math.abs(tone(episode(result.output, 2), 0.4) - 440) < 10);
  assert.ok(Math.abs(tone(episode(result.output, 2), 1.4) - 880) < 10);
});

test("an intact partial GOP may end a copy but cannot start the next one", async t => {
  const { source } = await fixture(t);
  highBitrate(episode(source), "testsrc2=s=160x240:r=25:d=4", 4, 100, 440, 0);
  const copied: string[] = [], encoded: string[] = [];
  const { output, stats } = await splitTimeline(source, 2, quiet, (message, data) => {
    if (message === "关键帧直切完成") copied.push(path.basename(String(data?.output)));
    if (message === "成品码率校验") encoded.push(path.basename(String(data?.output)));
  });
  assert.deepEqual(copied, ["第1集.partial.mp4"]);
  assert.deepEqual(encoded, ["第2集.partial.mp4"]);
  assert.deepEqual(stats, { copied: 1, reused: 0, encoded: { CPU: 1 } });
  assert.deepEqual(frameHashes(episode(output)), frameHashes(episode(source)).slice(0, 50));
});

test("a high average bitrate never lets a low-bitrate static segment bypass the output minimum", async t => {
  const { source } = await fixture(t);
  ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=960x540:r=25:d=2[m];color=c=black:s=960x540:r=25:d=2[s];[m][s]concat=n=2:v=1:a=0",
    "-c:v", "libx264", "-crf", "1", "-preset", "ultrafast", "-g", "50", "-sc_threshold", "0", episode(source)]);
  assert.ok((await probeVideo(episode(source))).bitrate >= 4_000_000);
  const logs: string[] = [];
  const { output } = await splitTimeline(source, 2, quiet, message => { logs.push(message); });
  assert.ok(logs.includes("关键帧直切完成"));
  assert.ok(logs.includes("直切校验未通过，改用精确转码"));
  assert.equal(logs.filter(message => message === "成品码率校验").length, 1);
  await verifyVideo(episode(output, 2), 2, quiet, { minimumBitrate: 4_000_000, expectedFrames: 50 });
});

test("a cut between keyframes keeps the requested first picture and does not include pre-roll", async t => {
  const { source } = await fixture(t);
  highBitrate(episode(source), "color=c=red:s=160x240:r=25:d=2[r];color=c=blue:s=160x240:r=25:d=3[b];[r][b]concat=n=2:v=1:a=0", 5, 250);
  const logs: string[] = [];
  const result = await splitTimeline(source, 2, quiet, message => { logs.push(message); });
  assert.equal(result.count, 2);
  assert.ok(!logs.includes("关键帧直切完成"));
  assert.ok(!logs.includes("合并结果就绪"));
  const second = episode(result.output, 2);
  const pixel = ffmpeg(["-i", second, "-frames:v", "1", "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
  assert.ok(pixel[2] > 200 && pixel[0] < 30);
  await verifyVideo(second, 3, quiet, { minimumBitrate: 4_000_000, expectedFrames: 75, requireAudio: true });
});

test("fractional frame cuts round on the whole timeline and preserve the exact total frame count", async t => {
  const { source } = await fixture(t);
  for (let i = 1; i <= 2; i++) color(episode(source, i), 13, i === 1 ? "red" : "blue", "160x240", 30000 / 1001, 13);
  const inputFrames = (await probeVideo(episode(source))).frames * 2;
  const messages: string[] = [];
  const { count, output } = await splitTimeline(source, 5, quiet, message => { messages.push(message); });
  assert.equal(count, 5);
  assert.ok(!messages.includes("合并结果就绪"));
  let frames = 0;
  for (let index = 1; index <= count; index++) {
    const info = await probeVideo(episode(output, index));
    frames += info.frames;
    if (index < count) assert.equal(frames, Math.round(5 * index * 30000 / 1001));
    assert.ok(Math.abs(info.duration - info.audioDuration) < 0.04);
  }
  assert.equal(frames, inputFrames);
});

test("a late cut on an offset timeline seeks before decoding and keeps its matching audio", async t => {
  const { root, source } = await fixture(t);
  const file = episode(source), output = path.join(root, "later.mp4");
  ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=160x240:r=25:d=8[r];color=c=blue:s=160x240:r=25:d=2[b];[r][b]concat=n=2:v=1:a=0",
    "-f", "lavfi", "-i", "sine=frequency=440:d=8[a];sine=frequency=880:d=2[b];[a][b]concat=n=2:v=0:a=1",
    "-c:v", "libx264", "-g", "25", "-c:a", "aac", "-output_ts_offset", "0.021", file]);
  const info = await probeVideo(file);
  assert.ok(info.start > 0);
  const args: string[][] = [];
  await encodeMinimumBitrate(file, output, 8, 2, (message, details) => {
    if (message === "FFmpeg 开始") args.push(details!.args as string[]);
  }, quiet, { source: info });
  const seek = args[0].indexOf("-ss");
  assert.ok(seek >= 0 && seek < args[0].indexOf("-i"));
  assert.ok(Number(args[0][seek + 1]) >= 6);
  const pixel = ffmpeg(["-i", output, "-frames:v", "1", "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
  assert.ok(pixel[2] > 200 && pixel[0] < 30);
  assert.ok(Math.abs(tone(output, 0.4) - 880) < 10);
});

test("AAC priming on a single long source is scanned once and offset-aware keyframes cut without a second merge", async t => {
  const { source, root } = await fixture(t);
  const raw = path.join(root, "raw.mp4"), file = episode(source);
  highBitrate(raw, "testsrc2=s=160x240:r=30:d=6", 6, 30);
  ffmpeg(["-i", raw, "-map", "0", "-c", "copy", "-output_ts_offset", "0.021333", file]);
  const info = await probeVideo(file);
  assert.ok(info.start > 0 && info.start < 0.03);
  assert.equal(info.duration, 6);
  const spawn = childProcess.spawn;
  let scans = 0;
  const mock = t.mock.method(childProcess, "spawn", ((binary: string, args: string[], options: object) => {
    if (args.includes("-show_packets")) scans++;
    return spawn(binary, args, options);
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    const logs: string[] = [];
    const result = await splitTimeline(source, 2, quiet, message => { logs.push(message); });
    assert.equal(scans, 1);
    assert.ok(!logs.includes("合并结果就绪"));
    assert.equal(logs.filter(message => message === "关键帧直切完成").length, 3);
    assert.deepEqual([1, 2, 3].flatMap(i => frameHashes(episode(result.output, i))), frameHashes(raw));
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("hardware failure or a low measured bitrate retries on CPU and disables the failed device for the job", async t => {
  const { root, source } = await fixture(t);
  const file = episode(source);
  color(file, 1, "blue", "640x360", 25, 1);
  const info = await probeVideo(file);
  const spawn = childProcess.spawn;
  let simulateError = true;
  const mock = t.mock.method(childProcess, "spawn", ((binary: string, args: string[], options: object) => {
    if (args.includes("h264_qsv")) {
      if (simulateError) args = ["-nostdin", "-no-such-argument"];
      else args = ["-nostdin", "-i", file, "-c", "copy", args.at(-1)!];
    }
    return spawn(binary, args, options);
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    for (const failure of ["driver", "bitrate"]) {
      simulateError = failure === "driver";
      const output = path.join(root, `${failure}.mp4`);
      const selector = createEncoderSelector(quiet);
      const encoders: EncoderSelector = { ...selector, choose: async () => "h264_qsv" };
      const result = await encodeMinimumBitrate(file, output, 0, 1, quiet, quiet, { source: info, encoders });
      assert.equal(result.encoder, "libx264");
      assert.ok(result.bitrate >= 4_000_000);
      assert.equal(result.frames, 25);
      assert.equal(await selector.choose(info, 45), "libx264");
    }
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("NVIDIA keeps frames on CUDA when eligible, retains NVENC after a decoder failure and avoids retrying that decoder", async t => {
  const { root, source } = await fixture(t);
  const file = episode(source);
  highBitrate(file, "testsrc2=s=160x240:r=25:d=1", 1, 25);
  const info = await probeVideo(file);
  const selector = createEncoderSelector(quiet);
  assert.ok(selector.canUseNvdec(info));
  assert.ok(selector.canUseNvdec({ ...info, codec: "hevc" }));
  assert.ok(!selector.canUseNvdec({ ...info, pixelFormat: "yuv420p10le" }));
  assert.ok(!selector.canUseNvdec({ ...info, rotated: true }));
  assert.ok(!selector.canUseNvdec({ ...info, width: 161 }));
  const encoders: EncoderSelector = { ...selector, choose: async () => "h264_nvenc" };
  const calls: string[][] = [];
  const spawn = childProcess.spawn;
  const mock = t.mock.method(childProcess, "spawn", ((binary: string, args: string[], options: object) => {
    if (args.includes("h264_nvenc")) {
      calls.push(args);
      // Simulate a missing decoder and an operational encoder without requiring NVIDIA in CI.
      args = args.includes("-hwaccel") ? ["-nostdin", "-no-such-argument"]
        : ["-nostdin", "-i", file, "-c", "copy", args.at(-1)!];
    }
    return spawn(binary, args, options);
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    for (let i = 1; i <= 2; i++) {
      const result = await encodeMinimumBitrate(file, path.join(root, `nvenc-${i}.mp4`), 0, 1, quiet, quiet,
        { source: info, encoders, expectedFrames: 25 });
      assert.equal(result.encoder, "h264_nvenc");
    }
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(args => args.includes("-hwaccel")), [true, false, false]);
    const accelerated = calls[0];
    assert.ok(accelerated.indexOf("-hwaccel") < accelerated.indexOf("-i"));
    assert.equal(accelerated[accelerated.indexOf("-hwaccel_output_format") + 1], "cuda");
    assert.equal(accelerated[accelerated.indexOf("-threads:v") + 1], "2");
    assert.ok(!calls[1].includes("-threads:v"), "software decode should use its normal thread budget");
    assert.equal(accelerated[accelerated.indexOf("-vf") + 1], "setpts=PTS-STARTPTS");
    assert.match(calls[1][calls[1].indexOf("-vf") + 1], /format=nv12/);
    assert.ok(selector.canUseNvdec({ ...info, codec: "hevc" }), "H.264 failure should not disable HEVC");
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("on Windows a working NVENC is preferred to integrated graphics and probed once per output size", { skip: process.platform !== "win32" }, async t => {
  const { source } = await fixture(t);
  color(episode(source), 0.2, "red", "640x360");
  const info = await probeVideo(episode(source));
  const probes: string[] = [];
  const selector = createEncoderSelector(quiet, async (codec, video) => { probes.push(`${codec}:${video.width}x${video.height}`); });
  assert.equal(await selector.choose(info, 45), "h264_nvenc");
  assert.equal(await selector.choose(info, 60), "h264_nvenc");
  assert.deepEqual(probes, ["h264_nvenc:640x360"]);
  assert.equal(await selector.choose({ ...info, width: 1280, height: 720 }, 45), "h264_nvenc");
  assert.deepEqual(probes, ["h264_nvenc:640x360", "h264_nvenc:1280x720"]);
  const integrated = createEncoderSelector(quiet, async codec => {
    if (codec === "h264_nvenc") throw new Error("No NVENC device");
  });
  assert.equal(await integrated.choose(info, 45), "h264_qsv");
  const cpu = createEncoderSelector(quiet, async () => { throw new Error("Missing driver"); });
  assert.equal(await cpu.choose(info, 45), "libx264");
});

test("segment plans merge short tails into the previous episode, cover every second and reject invalid settings", () => {
  assert.deepEqual(segmentPlan(95, 45), [{ start: 0, duration: 45 }, { start: 45, duration: 50 }]);
  assert.deepEqual(segmentPlan(90, 45), [{ start: 0, duration: 45 }, { start: 45, duration: 45 }]);
  assert.equal(segmentPlan(0.04, 45)[0].duration, 0.04);
  assert.equal(segmentPlan(45.04, 45)[0].duration.toFixed(2), "45.04");
  assert.equal(segmentPlan(3.003, 1, 30000 / 1001).length, 3);
  for (const value of [NaN, 0, -1, 0.5, 3601]) assert.throws(() => segmentPlan(5, value));
});

test("single-frame, static and short tail outputs all meet 4 Mbps without extending the video", async t => {
  const { source } = await fixture(t);
  for (const [index, duration] of [0.04, 0.2, 0.5].entries()) color(episode(source, index + 1), duration);
  const optimized = await splitTimeline(source, NaN, quiet, quiet, { mergeAndSplit: false });
  for (const [index, duration] of [0.04, 0.2, 0.5].entries()) {
    const info = await verifyVideo(episode(optimized.output, index + 1), duration, quiet, { minimumBitrate: 4_000_000 });
    assert.ok(info.bitrate >= 4_000_000);
  }
  const tailSource = path.join(path.dirname(source), "短尾段");
  await mkdir(tailSource); color(episode(tailSource), 2.2);
  const split = await splitTimeline(tailSource, 1, quiet, quiet);
  assert.equal(split.count, 2);
  await verifyVideo(episode(split.output, 2), 1.2, quiet, { minimumBitrate: 4_000_000 });
  // Simulate an old run that left a standalone short tail.
  await copyFile(episode(split.output), episode(split.output, 3));
  await splitTimeline(tailSource, 1, quiet, quiet);
  await assert.rejects(access(episode(split.output, 3)));

});

test("short/missing audio preserves all video, fills silence and keeps the correct content on both sides of the join", async t => {
  const { source } = await fixture(t);
  color(episode(source), 3, "red", "160x240", 25, 0.5);
  color(episode(source, 2), 3, "blue");
  const result = await splitTimeline(source, 2, quiet, quiet);
  assert.equal(result.count, 3);
  const merged = path.join(result.output, ".video-separation-cache", "merged.mp4");
  const info = await verifyVideo(merged, 6, quiet, { requireAudio: true });
  assert.ok(Math.abs(info.audioDuration - 6) < 0.05);
  const pixel = (seconds: number) => ffmpeg(["-ss", String(seconds), "-i", merged, "-frames:v", "1", "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
  const red = pixel(2.5), blue = pixel(3.5);
  assert.ok(red[0] > 200 && red[2] < 30);
  assert.ok(blue[2] > 200 && blue[0] < 30);
  for (let index = 1; index <= 3; index++) await verifyVideo(episode(result.output, index), 2, quiet, { minimumBitrate: 4_000_000, requireAudio: true });
});

test("different dimensions and frame rates normalize safely; longer audio does not extend video", async t => {
  const { source } = await fixture(t);
  color(episode(source), 1, "red", "160x240", 25, 3);
  color(episode(source, 2), 1, "blue", "240x160", 30);
  const result = await splitTimeline(source, 1, quiet, quiet);
  assert.equal(result.count, 2);
  for (let index = 1; index <= 2; index++) await verifyVideo(episode(result.output, index), 1, quiet, { minimumBitrate: 4_000_000 });
});

test("mixed sizes and sample rates at the same frame rate normalize during the final encode", async t => {
  const { source } = await fixture(t);
  color(episode(source), 5, "red", "160x240", 25, 5);
  ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=320x480:r=25:d=5",
    "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=44100:d=5", "-c:v", "libx264", "-c:a", "aac", episode(source, 2)]);
  const messages: string[] = [];
  const result = await splitTimeline(source, 3, quiet, message => { messages.push(message); });
  assert.equal(result.count, 3);
  assert.ok(!messages.includes("合并结果就绪"));
  assert.equal(messages.filter(m => m === "成品码率校验").length, 3);
  for (let i = 1; i <= result.count; i++) {
    const info = await probeVideo(episode(result.output, i));
    assert.equal(info.frames, i === 3 ? 100 : 75);
    assert.equal(info.width, 160);
    assert.equal(info.height, 240);
    assert.ok(info.bitrate >= 4_000_000);
  }
  assert.ok(Math.abs(tone(episode(result.output, 2), 1.5) - 440) < 10);
  assert.ok(Math.abs(tone(episode(result.output, 2), 2.4) - 880) < 10);
});

test("delayed audio and nonzero video timestamps keep silence and sound in sync in both modes", async t => {
  const { source } = await fixture(t);
  ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=160x240:r=25:duration=3",
    "-itsoffset", "0.5", "-f", "lavfi", "-i", "sine=duration=2:sample_rate=48000",
    "-c:v", "libx264", "-c:a", "aac", "-output_ts_offset", "5", episode(source)]);
  for (const mergeAndSplit of [true, false]) {
    const result = await splitTimeline(source, 3, quiet, quiet, { mergeAndSplit });
    const file = episode(result.output);
    await verifyVideo(file, 3, quiet, { minimumBitrate: 4_000_000, requireAudio: true });
    const rms = (start: number) => {
      const pcm = ffmpeg(["-ss", String(start), "-i", file, "-t", "0.2", "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"]);
      assert.ok(pcm.length > 1000);
      let energy = 0;
      for (let index = 0; index < pcm.length; index += 4) energy += pcm.readFloatLE(index) ** 2;
      return Math.sqrt(energy / (pcm.length / 4));
    };
    assert.ok(rms(0) < 0.001, "the original leading silence must remain");
    assert.ok(rms(0.75) > 0.03, "the delayed tone must not be discarded");
  }
  const split = await splitTimeline(source, 1, quiet, quiet);
  const pcm = ffmpeg(["-ss", "0.1", "-i", episode(split.output, 2), "-t", "0.2", "-vn", "-ac", "1", "-f", "f32le", "pipe:1"]);
  let energy = 0;
  for (let index = 0; index < pcm.length; index += 4) energy += pcm.readFloatLE(index) ** 2;
  assert.ok(Math.sqrt(energy / (pcm.length / 4)) > 0.03, "nonzero split seeks must retain their matching audio");
});

test("fractional frame rates do not create empty sub-frame tail files", async t => {
  const { source } = await fixture(t);
  color(episode(source), 3, "red", "160x240", 30000 / 1001);
  const result = await splitTimeline(source, 1, quiet, quiet);
  assert.equal(result.count, 3);
  const expected = (await probeVideo(episode(source))).duration;
  let total = 0;
  for (let index = 1; index <= result.count; index++) total += (await probeVideo(episode(result.output, index))).duration;
  assert.ok(Math.abs(total - expected) <= 1 / 29.97 + 0.005);
});

test("full decoding rejects corrupt pictures even when duration and bitrate metadata still pass", async t => {
  const { root, source } = await fixture(t);
  const input = episode(source); color(input, 1);
  const encoded = path.join(root, "encoded.mp4");
  await encodeMinimumBitrate(input, encoded, 0, 1, quiet, quiet);
  const data = await readFile(encoded);
  const mdat = data.indexOf(Buffer.from("mdat"));
  assert.ok(mdat > 0);
  data.fill(0, mdat + 4, mdat + 200);
  await writeFile(encoded, data);
  const metadata = await probeVideo(encoded);
  assert.ok(metadata.bitrate >= 4_000_000);
  assert.equal(metadata.duration, 1);
  await assert.rejects(verifyVideo(encoded, 1, quiet, { minimumBitrate: 4_000_000 }));
});

test("interrupted runs resume certified segments and regenerate a swapped same-duration, same-bitrate file", async t => {
  const { source } = await fixture(t);
  color(episode(source), 1, "red"); color(episode(source, 2), 1, "blue");
  await assert.rejects(splitTimeline(source, 1, message => {
    if (message.includes("补充分离 2/2")) throw new Error("模拟中断");
  }, quiet), /模拟中断/);
  const messages: string[] = [];
  const result = await splitTimeline(source, 1, message => { messages.push(message); }, quiet);
  assert.ok(messages.some(message => message.includes("跳过 1/2")));
  assert.deepEqual(result.stats, { copied: 0, reused: 1, encoded: { CPU: 1 } });
  const correct = await readFile(episode(result.output));
  await copyFile(episode(result.output, 2), episode(result.output));
  messages.length = 0;
  await splitTimeline(source, 1, message => { messages.push(message); }, quiet);
  assert.ok(messages.some(message => message.includes("补充分离 1/2")));
  assert.ok(messages.some(message => message.includes("跳过 2/2")));
  assert.deepEqual(await readFile(episode(result.output)), correct);
  // Legacy manifests must never bless truncated old merges.
  const cache = path.join(result.output, ".video-separation-cache");
  const manifestPath = path.join(cache, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await copyFile(episode(result.output), path.join(cache, "merged.mp4"));
  await writeFile(manifestPath, JSON.stringify({ fingerprint: manifest.fingerprint, seconds: 1, duration: 1 }));
  await splitTimeline(source, 1, quiet, quiet);
  await verifyVideo(path.join(cache, "merged.mp4"), 2, quiet);
});

test("a failed direct render retries via a verified merge and preserves earlier certified outputs", async t => {
  const { source } = await fixture(t);
  color(episode(source), 3);
  const spawn = childProcess.spawn;
  let renders = 0;
  const mock = t.mock.method(childProcess, "spawn", ((binary: string, args: string[], options: object) => {
    if (args.includes("libx264") && args.includes("concat") && ++renders === 2)
      args = ["-nostdin", "-no-such-argument"];
    return spawn(binary, args, options);
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    const events: string[] = [];
    const { output } = await splitTimeline(source, 1, quiet, message => { events.push(message); });
    assert.equal(renders, 2);
    assert.ok(events.includes("直接分割失败，改用兼容合并"));
    assert.ok(events.includes("合并结果就绪"));
    const manifest = JSON.parse(await readFile(path.join(output, ".video-separation-cache", "manifest.json"), "utf8"));
    assert.equal(Object.keys(manifest.outputs).length, 3);
    const progress: string[] = [];
    await splitTimeline(source, 1, m => { progress.push(m); }, quiet);
    assert.equal(progress.filter(m => m.includes("跳过")).length, 3);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("interrupting encoder progress does not start a compatibility merge", async t => {
  const { source } = await fixture(t);
  color(episode(source), 2);
  const messages: string[] = [];
  await assert.rejects(splitTimeline(source, 1, message => {
    if (message.includes("精确分割")) throw new Error("停止处理");
  }, message => { messages.push(message); }), /停止处理/);
  assert.ok(!messages.includes("FFmpeg 开始"));
});

test("bitrate retry uses actual output measurements, stops after three attempts and removes failed temporary output", async t => {
  const { root, source } = await fixture(t);
  const input = episode(source); color(input, 0.2);
  const output = path.join(root, "retry.mp4");
  const spawn = childProcess.spawn;
  let encodes = 0, retries = 0, alwaysLow = false;
  const mock = t.mock.method(childProcess, "spawn", ((file: string, args: string[], options: object) => {
    if (args.includes("libx264")) {
      encodes++;
      if (encodes === 1 || alwaysLow) {
        args = [...args];
        for (const flag of ["-b:v", "-minrate", "-maxrate", "-bufsize"]) args[args.indexOf(flag) + 1] = "500k";
      }
    }
    return spawn(file, args, options);
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    await encodeMinimumBitrate(input, output, 0, 0.2, quiet, () => { retries++; });
    assert.equal(retries, 1); assert.equal(encodes, 2);
    assert.ok((await probeVideo(output)).bitrate >= 4_000_000);
    alwaysLow = true; encodes = 0; retries = 0;
    await assert.rejects(encodeMinimumBitrate(input, output, 0, 0.2, quiet, () => { retries++; }), /自动调整 3 次/);
    assert.equal(encodes, 3); assert.equal(retries, 2);
    await assert.rejects(access(output));
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("source changes during processing cannot be reported as a completed task", async t => {
  const { source } = await fixture(t);
  const input = episode(source); color(input, 1);
  let changed = false;
  await assert.rejects(splitTimeline(source, 1, async message => {
    if (message.includes("补充分离") && !changed) {
      changed = true;
      await writeFile(input, Buffer.concat([await readFile(input), Buffer.from("changed")]));
    }
  }, quiet), /处理期间源视频已变化/);
});
