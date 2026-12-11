import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { test } from "node:test";

const require = createRequire(import.meta.url);
test("Apple acceleration checks real media output and GPU failure recovery", async () => {
  const mediaPaths = [path.dirname(require("ffmpeg-static")),
    process.platform === "darwin" && process.arch === "arm64"
      ? path.dirname(require.resolve("@ffprobe-installer/darwin-arm64/package.json"))
      : path.dirname(require("ffprobe-static").path)];
  const result = await promisify(execFile)(process.platform === "win32" ? "python" : "python3",
    ["-B", fileURLToPath(new URL("../python/tests/test_mac_acceleration.py", import.meta.url))],
    { env: { ...process.env, PATH: [...mediaPaths, process.env.PATH].join(path.delimiter) } });
  assert.match(result.stderr, /OK/);
});
