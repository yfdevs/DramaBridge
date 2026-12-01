import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { segmentPlan, separateVideos } from "../src/index.js";
import { encodeMinimumBitrate, probeVideo, verifyVideo } from "../src/pipeline.js";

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
  const optimized = await separateVideos(source, NaN, quiet, quiet, { mergeAndSplit: false });
  for (const [index, duration] of [0.04, 0.2, 0.5].entries()) {
    const info = await verifyVideo(episode(optimized.output, index + 1), duration, quiet, { minimumBitrate: 4_000_000 });
    assert.ok(info.bitrate >= 4_000_000);
  }
  const tailSource = path.join(path.dirname(source), "短尾段");
  await mkdir(tailSource); color(episode(tailSource), 2.2);
  const split = await separateVideos(tailSource, 1, quiet, quiet);
  assert.equal(split.count, 2);
  await verifyVideo(episode(split.output, 2), 1.2, quiet, { minimumBitrate: 4_000_000 });
  // Simulate an old run that left a standalone short tail.
  await copyFile(episode(split.output), episode(split.output, 3));
  await separateVideos(tailSource, 1, quiet, quiet);
  await assert.rejects(access(episode(split.output, 3)));

});

test("short/missing audio preserves all video, fills silence and keeps the correct content on both sides of the join", async t => {
  const { source } = await fixture(t);
  color(episode(source), 3, "red", "160x240", 25, 0.5);
  color(episode(source, 2), 3, "blue");
  const result = await separateVideos(source, 2, quiet, quiet);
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
  const result = await separateVideos(source, 1, quiet, quiet);
  assert.equal(result.count, 2);
  for (let index = 1; index <= 2; index++) await verifyVideo(episode(result.output, index), 1, quiet, { minimumBitrate: 4_000_000 });
});

test("delayed audio and nonzero video timestamps keep silence and sound in sync in both modes", async t => {
  const { source } = await fixture(t);
  ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=160x240:r=25:duration=3",
    "-itsoffset", "0.5", "-f", "lavfi", "-i", "sine=duration=2:sample_rate=48000",
    "-c:v", "libx264", "-c:a", "aac", "-output_ts_offset", "5", episode(source)]);
  for (const mergeAndSplit of [true, false]) {
    const result = await separateVideos(source, 3, quiet, quiet, { mergeAndSplit });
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
  const split = await separateVideos(source, 1, quiet, quiet);
  const pcm = ffmpeg(["-ss", "0.1", "-i", episode(split.output, 2), "-t", "0.2", "-vn", "-ac", "1", "-f", "f32le", "pipe:1"]);
  let energy = 0;
  for (let index = 0; index < pcm.length; index += 4) energy += pcm.readFloatLE(index) ** 2;
  assert.ok(Math.sqrt(energy / (pcm.length / 4)) > 0.03, "nonzero split seeks must retain their matching audio");
});

test("fractional frame rates do not create empty sub-frame tail files", async t => {
  const { source } = await fixture(t);
  color(episode(source), 3, "red", "160x240", 30000 / 1001);
  const result = await separateVideos(source, 1, quiet, quiet);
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
  await assert.rejects(separateVideos(source, 1, message => {
    if (message.includes("补充分离 2/2")) throw new Error("模拟中断");
  }, quiet), /模拟中断/);
  const messages: string[] = [];
  const result = await separateVideos(source, 1, message => { messages.push(message); }, quiet);
  assert.ok(messages.some(message => message.includes("跳过 1/2")));
  const correct = await readFile(episode(result.output));
  await copyFile(episode(result.output, 2), episode(result.output));
  messages.length = 0;
  await separateVideos(source, 1, message => { messages.push(message); }, quiet);
  assert.ok(messages.some(message => message.includes("补充分离 1/2")));
  assert.ok(messages.some(message => message.includes("跳过 2/2")));
  assert.deepEqual(await readFile(episode(result.output)), correct);
  // Legacy manifests must never bless truncated old merges.
  const cache = path.join(result.output, ".video-separation-cache");
  const manifestPath = path.join(cache, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await copyFile(episode(result.output), path.join(cache, "merged.mp4"));
  await writeFile(manifestPath, JSON.stringify({ fingerprint: manifest.fingerprint, seconds: 1, duration: 1 }));
  await separateVideos(source, 1, quiet, quiet);
  await verifyVideo(path.join(cache, "merged.mp4"), 2, quiet);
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
  await assert.rejects(separateVideos(source, 1, async message => {
    if (message.includes("补充分离") && !changed) {
      changed = true;
      await writeFile(input, Buffer.concat([await readFile(input), Buffer.from("changed")]));
    }
  }, quiet), /处理期间源视频已变化/);
});
