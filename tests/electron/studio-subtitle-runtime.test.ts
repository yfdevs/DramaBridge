import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareSubtitleRuntime, pythonFailure } from "../../packages/subtitle-removal/src/runtime";
import { removeSubtitles } from "../../packages/subtitle-removal/src/index";
import { formatUserFacingError } from "../../packages/automation-logging/src/error-layout";

const execFileAsync = promisify(execFile);

test("pausing subtitle removal stops the worker and waits for its exit", async t => {
  const runtimeRoot = await mkdtemp(path.join(tmpdir(), "studio-stop-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  await mkdir(path.join(runtimeRoot, "python"));
  await writeFile(path.join(runtimeRoot, "python/worker.py"), [
    "import json, os, sys, time",
    "sys.stdin.read()",
    "print(json.dumps({'progress': {'index': os.getpid()}}), flush=True)",
    "time.sleep(10)",
  ].join("\n"));
  const controller = new AbortController();
  let pid = 0;
  await assert.rejects(removeSubtitles(["sample.mp4"], {
    runtimeRoot, python: process.platform === "win32" ? "python" : "python3", signal: controller.signal,
    onProgress: event => { pid = event.index; controller.abort(); },
  }), { name: "AbortError" });
  assert.ok(pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("Windows Store Python errors have an actionable diagnosis", () => {
  const message = "Python was not found; run without arguments to install from the Microsoft Store";
  for (const value of [pythonFailure(message).message, formatUserFacingError(message)]) {
    assert.match(value, /Python 3\.12/);
    assert.doesNotMatch(value, /原因尚未确认|run without arguments/);
  }
});

test("pip errors point to the failing resource without exposing a package URL", () => {
  for (const [detail, expected] of [
    ["[Errno 28] No space left", /磁盘空间不足/],
    ["[WinError 5] Access denied", /权限/],
    ["CERTIFICATE_VERIFY_FAILED", /证书/],
    ["ReadTimeoutError", /超时/],
    ["No matching distribution found for torch", /No matching distribution/],
  ] as const) {
    const message = pythonFailure("Command failed\npip 安装失败，ERROR: " + detail + " https://host/token").message;
    assert.match(message, expected);
    assert.doesNotMatch(message, /token|Command failed/);
  }
});

test("missing Python triggers setup before any media work and reports offline failure", async t => {
  const runtimeRoot = await mkdtemp(path.join(tmpdir(), "studio-runtime-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  await mkdir(path.join(runtimeRoot, "python"));
  await writeFile(path.join(runtimeRoot, "python/worker.py"), "");
  const environmentRoot = path.join(runtimeRoot, "用户数据");
  const messages: string[] = [];
  await assert.rejects(prepareSubtitleRuntime({
    runtimeRoot, environmentRoot, candidates: [],
    progress: message => messages.push(message),
    prepareInstaller: async root => {
      assert.equal(root, environmentRoot);
      throw new Error("offline");
    },
  }), /准备 Python 3\.12失败.*网络.*\noffline/);
  assert.match(messages.join(" "), /自动安装/);
});

test("a previously installed CPU environment is repaired in place once and STTN is rechecked", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "studio-gpu-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const environmentRoot = path.join(root, "user-data");
  const env = path.join(environmentRoot, ".venv");
  const python = path.join(env, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const scripts = path.join(root, "python");
  await mkdir(scripts);
  await mkdir(path.join(root, "models"));
  for (const file of ["python/worker.py", "python/av.py", "python/rapidocr_onnxruntime.py", "models/generator.py", "models/sttn.pth"])
    await writeFile(path.join(root, file), "");
  await writeFile(path.join(scripts, "engine.py"), "class Engine: pass\n");
  await execFileAsync(process.platform === "win32" ? "python" : "python3", ["-m", "venv", "--without-pip", env]);
  await writeFile(path.join(scripts, "setup_runtime.py"), [
    "import sys",
    "from pathlib import Path",
    "log = Path(sys.prefix) / 'trace'",
    "def runtime_status(): return 'cuda' if log.exists() else 'cu128'",
    "def needs_cuda_ocr(): return '--install-ocr' not in log.read_text()",
    "if __name__ == '__main__':",
    "    with log.open('a') as f: print(*sys.argv[1:], file=f)",
    "    if sys.argv[1] == '--verify-sttn': print('RTX 5060')",
  ].join("\n"));
  const options = {
    runtimeRoot: root, environmentRoot, candidates: [],
    prepareInstaller: async () => { throw new Error("unexpected Python installation"); },
    progress: () => {},
  };
  for (let i = 0; i < 2; i++) assert.equal((await prepareSubtitleRuntime(options)).python, python);
  const model = path.join(root, "models");
  assert.deepEqual((await readFile(path.join(env, "trace"), "utf8")).trim().split(/\r?\n/), [
    "--repair-cuda cu128", "--install-ocr", "--verify-sttn " + model, "--verify-sttn " + model,
  ]);
});

test("a failed CUDA download uses a verified CPU wheel once per session and rejects unusable CUDA", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "studio-cpu-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const environmentRoot = path.join(root, "user-data");
  const env = path.join(environmentRoot, ".venv");
  const scripts = path.join(root, "python");
  await mkdir(scripts);
  await mkdir(path.join(root, "models"));
  for (const file of ["python/worker.py", "python/av.py", "python/rapidocr_onnxruntime.py", "models/generator.py", "models/sttn.pth"])
    await writeFile(path.join(root, file), "");
  await writeFile(path.join(scripts, "engine.py"), "class Engine: pass\n");
  await execFileAsync(process.platform === "win32" ? "python" : "python3", ["-m", "venv", "--without-pip", env]);
  await writeFile(path.join(scripts, "setup_runtime.py"), [
    "from pathlib import Path",
    "def runtime_status(allow_cpu=False): return 'unavailable' if Path('broken').exists() else 'cpu' if allow_cpu else 'cu128'",
    "def needs_cuda_ocr(): return False",
    "if __name__ == '__main__':",
    "    with open('attempts', 'a') as f: f.write('1')",
    "    print('CUDA_FALLBACK cu128 ReadTimeoutError')",
  ].join("\n"));
  const messages: string[] = [];
  const options = {
    runtimeRoot: root, environmentRoot, candidates: [],
    prepareInstaller: async () => { throw new Error("unexpected Python installation"); },
    progress: (message: string) => messages.push(message),
  };
  await prepareSubtitleRuntime(options);
  await prepareSubtitleRuntime(options);
  assert.equal(await readFile(path.join(scripts, "attempts"), "utf8"), "1");
  assert.ok(messages.some(message => /CPU.*超时/.test(message)));
  await writeFile(path.join(scripts, "broken"), "");
  await assert.rejects(prepareSubtitleRuntime(options), /未能使用 NVIDIA/);
});
