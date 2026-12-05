import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readVideoStreamMetadata, resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { prepareTencentHuolongEpisodeVideos } from "../../src/shared/video-materials.js";
import { createTencentHuolongTaskFixture } from "../fixtures/task-fixture.js";

test("reports all invalid episode durations before encoding", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-video-spec-"));
  try {
    const task = createTencentHuolongTaskFixture();
    const directory = path.join(root, task.originalTitle);
    await mkdir(directory);
    for (const [index, source] of ["s=720x1280:d=2", "s=1080x1920:d=1"].entries()) {
      await promisify(execFile)(resolveFfmpegExecutablePath(), [
        "-y", "-f", "lavfi", "-i", `color=c=black:r=1:${source}`,
        "-c:v", "libx264", "-threads", "1", path.join(directory, `第${index + 1}集.mp4`),
      ], { windowsHide: true });
    }
    await assert.rejects(prepareTencentHuolongEpisodeVideos(task, {
      localMaterialRoot: root, assetDownloadDir: path.join(root, "assets"),
    }), /VIDEO_SPEC_INVALID: 第1集 2\.00秒（需要30秒至90分钟）；第2集 1\.00秒（需要30秒至90分钟）/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prepares a 720p episode for upload even when its source bitrate already passes", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-video-upscale-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = createTencentHuolongTaskFixture();
  const directory = path.join(root, task.originalTitle);
  await mkdir(directory);
  const source = path.join(directory, "第1集.mp4");
  await promisify(execFile)(resolveFfmpegExecutablePath(), [
    "-y", "-f", "lavfi", "-i", "color=c=black:r=5:s=720x1280:d=30",
    "-c:v", "libx264", "-threads", "1", "-b:v", "6600k", "-minrate", "6600k",
    "-maxrate", "6600k", "-bufsize", "13200k", "-x264-params", "nal-hrd=cbr:force-cfr=1", source,
  ], { windowsHide: true });
  const options = { localMaterialRoot: root, assetDownloadDir: path.join(root, "assets") };
  const [episode] = await prepareTencentHuolongEpisodeVideos(task, options);
  assert.ok(episode?.transcoded);
  assert.notEqual(episode.file, source);
  const input = await readVideoStreamMetadata(source);
  assert.deepEqual([input.width, input.height], [720, 1280]);
  assert.ok(input.videoBitrateKbps >= 6000);
  const output = await readVideoStreamMetadata(episode.file);
  assert.deepEqual([output.width, output.height, output.durationSeconds], [1080, 1920, 30]);
  assert.ok(output.videoBitrateKbps >= 6000);
  const [retry] = await prepareTencentHuolongEpisodeVideos(task, options);
  assert.equal(retry?.file, episode.file);
});
