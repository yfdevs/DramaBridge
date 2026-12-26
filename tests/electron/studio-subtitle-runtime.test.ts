import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareSubtitleRuntime, pythonFailure } from "../../packages/subtitle-removal/src/runtime";
import { formatUserFacingError } from "../../packages/automation-logging/src/error-layout";

const execFileAsync = promisify(execFile);

test("Windows Store Python errors have an actionable diagnosis", () => {
  const message = "Python was not found; run without arguments to install from the Microsoft Store";
  for (const value of [pythonFailure(message).message, formatUserFacingError(message)]) {
    assert.match(value, /Python 3\.12/);
    assert.doesNotMatch(value, /原因尚未确认|run without arguments/);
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
