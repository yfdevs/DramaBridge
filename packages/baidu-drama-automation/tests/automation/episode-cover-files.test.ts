import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readImageDimensions, resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { createEpisodeCoverFileResolver } from "../../src/automation/episode-cover-files.js";

test("extracts from the requested episode only, sharing its frame across orientations", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "baidu-episode-frame-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, "短剧-第2集.mp4");
  execFileSync(resolveFfmpegExecutablePath(), [
    "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=64x96:d=1", "-c:v", "mpeg4", video,
  ]);
  const fallback = { landscape: "海报横.jpg", portrait: "海报竖.jpg" };
  const logs: string[] = [];
  const resolve = createEpisodeCoverFileResolver(
    { files: [video, path.join(dir, "短剧-第1集.mp4")], uploadDir: dir },
    fallback,
    (message) => logs.push(message),
  );
  assert.deepEqual(await readdir(dir), [path.basename(video)]);
  const [portrait, landscape] = await Promise.all([resolve(2, "portrait"), resolve(2, "landscape")]);
  assert.deepEqual(await readImageDimensions(portrait), { width: 1200, height: 1600 });
  assert.deepEqual(await readImageDimensions(landscape), { width: 1280, height: 720 });
  assert.equal((await readdir(path.dirname(portrait))).filter(name => name.startsWith("frame-")).length, 1);
  assert.equal(await resolve(2, "landscape"), landscape);
  assert.deepEqual(logs, []);
  assert.equal(await resolve(3, "landscape"), fallback.landscape);
  assert.match(logs[0], /第3集横版/);
  const brokenVideo = path.join(dir, "短剧-第1集.mp4");
  await writeFile(brokenVideo, "invalid video");
  assert.equal(await resolve(1, "portrait"), fallback.portrait);
  assert.match(logs[1], /第1集竖版/);
});
