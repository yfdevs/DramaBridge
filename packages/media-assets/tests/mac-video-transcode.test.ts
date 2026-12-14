/// <reference types="node" />

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import {
  readVideoStreamMetadata, resolveFfmpegExecutablePath, resolveFfprobeExecutablePath,
  VideoTranscodeQueue,
} from "../src/video-transcode.js";

const run = promisify(execFile);
const appleSilicon = process.platform === "darwin" && process.arch === "arm64";

test("shared video tools use native ARM64 FFmpeg and FFprobe", { skip: !appleSilicon }, async () => {
  for (const binary of [resolveFfmpegExecutablePath(), resolveFfprobeExecutablePath()]) {
    const result = await run("/usr/bin/lipo", ["-archs", binary]);
    assert.equal(result.stdout.trim(), "arm64");
  }
});

test("Apple compression still obeys file size and duration gates", { skip: !appleSilicon }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mac-video-transcode-"));
  const input = path.join(root, "source.mp4");
  try {
    await run(resolveFfmpegExecutablePath(), ["-v", "error", "-f", "lavfi", "-i",
      "testsrc2=s=1280x720:r=30:d=2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "1", input]);
    assert.ok((await stat(input)).size > 250_000);
    const logs: string[] = [];
    const queue = new VideoTranscodeQueue({ concurrency: 1 });
    const result = await queue.add({ inputFile: input, cacheRootDir: path.join(root, "cache"),
      policy: { maxFileBytes: 250_000, targetFileBytes: 200_000 }, onLog: line => logs.push(line) });
    assert.equal(result.transcoded, true);
    assert.ok(result.outputSize < 250_000);
    assert.ok(Math.abs((await readVideoStreamMetadata(result.file)).durationSeconds - 2) < .1);
    assert.ok(logs.some(line => /Apple/.test(line)), logs.join("\n"));
    t.diagnostic(logs.filter(line => /Apple|retry/.test(line)).join("\n"));
    assert.ok((await stat(input)).size > 250_000, "source file must remain intact");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
