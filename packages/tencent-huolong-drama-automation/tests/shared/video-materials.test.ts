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

test("reports every episode needing replacement with its resolution or duration issue", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-video-spec-"));
  try {
    const task = createTencentHuolongTaskFixture();
    const directory = path.join(root, task.originalTitle);
    await mkdir(directory);
    for (const [index, source] of ["s=320x240:d=30", "s=1080x1920:d=1"].entries()) {
      await promisify(execFile)(resolveFfmpegExecutablePath(), [
        "-y", "-f", "lavfi", "-i", `color=c=black:r=1:${source}`,
        "-c:v", "libx264", "-threads", "1", path.join(directory, `第${index + 1}集.mp4`),
      ], { windowsHide: true });
    }
    await assert.rejects(prepareTencentHuolongEpisodeVideos(task, {
      localMaterialRoot: root, assetDownloadDir: path.join(root, "assets"),
    }), /VIDEO_SPEC_INVALID: 第1集 320x240（短边需要至少1080像素）；第2集 1\.00秒（需要30秒至90分钟）/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
