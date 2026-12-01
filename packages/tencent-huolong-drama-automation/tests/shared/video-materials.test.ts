import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { prepareTencentHuolongEpisodeVideos } from "../../src/shared/video-materials.js";
import { createTencentHuolongTaskFixture } from "../fixtures/task-fixture.js";

test("rejects incomplete source video before any upload or album creation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-video-spec-"));
  try {
    const task = createTencentHuolongTaskFixture();
    const directory = path.join(root, task.originalTitle);
    await mkdir(directory);
    await promisify(execFile)(resolveFfmpegExecutablePath(), [
      "-y", "-f", "lavfi", "-i", "color=c=black:s=320x240:r=1:d=1",
      "-c:v", "libx264", "-threads", "1", path.join(directory, "第1集.mp4"),
    ], { windowsHide: true });
    await assert.rejects(prepareTencentHuolongEpisodeVideos(task, {
      localMaterialRoot: root, assetDownloadDir: path.join(root, "assets"),
    }), /VIDEO_SPEC_INVALID: 第1集 320x240/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
