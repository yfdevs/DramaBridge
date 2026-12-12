import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareYoutubeAcceleration } from "../src/acceleration.js";
import { YoutubePythonRuntime } from "../src/index.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

function fixture(plan: object, probes: object[]) {
  const calls: string[][] = [];
  const logs: string[] = [];
  const execute = async (_stage: string, executable: string, args: string[]) => {
    assert.equal(executable, "managed-python");
    calls.push(args);
    return JSON.stringify(args.includes("--plan") ? plan : probes.shift());
  };
  const installs: string[][] = [];
  return { calls, logs, installs, options: {
    python: "managed-python", sourceDirectory: "runtime-source", execute,
    networkExecute: async (_stage: string, executable: string, args: string[]) => {
      assert.equal(executable, "managed-python");
      installs.push(args);
      return "installed";
    }, log: (line: string) => logs.push(line),
  } };
}

test("CPU-only PyTorch is replaced by the hardware-selected GPU wheel and real operators are checked", async () => {
  for (const backend of ["cuda", "xpu", "rocm"]) {
    const index = `https://vendor.example/${backend}`;
    const sdk = backend === "rocm" ? ["https://vendor.example/sdk.whl"] : undefined;
    const f = fixture({backend, index, sdk, packages: ["torch==vendor-version"]}, [
      { device: "cpu", errors: [] },
      { device: backend === "rocm" ? "cuda" : backend, backend, errors: [], model_check: "passed", torch_version: "vendor-version" },
    ]);
    const verify = await prepareYoutubeAcceleration(f.options);
    assert.equal(f.installs.length, sdk ? 2 : 1);
    assert.deepEqual(f.installs.at(-1)?.slice(-3), ["--index-url", index, "torch==vendor-version"]);
    if (sdk) assert.equal(f.installs[0]!.at(-1), sdk[0]);
    await verify();
    assert.ok(f.calls.at(-1)?.includes("--model"));
    assert.ok(f.logs.some(line => line.includes("实际设备")));
  }
});

test("working GPU runtimes are preserved and unsupported hardware does not trigger a GPU download", async () => {
  const gpu = {device: "cuda", backend: "cuda", errors: [], torch_version: "working"};
  const f = fixture({backend: "cuda", packages: ["torch==other"]}, [gpu, gpu]);
  await (await prepareYoutubeAcceleration(f.options))();
  assert.equal(f.installs.length, 0);
  const cpu = fixture({backend: "cpu", reason: "unsupported GPU"}, [{device: "cpu", errors: []}]);
  await (await prepareYoutubeAcceleration(cpu.options))();
  assert.equal(cpu.installs.length, 0);
  assert.ok(cpu.logs.includes("unsupported GPU"));
});

test("a GPU wheel that still cannot execute kernels or the cached model fails verification visibly", async () => {
  const f = fixture({backend: "cuda", packages: ["torch==vendor-version"]}, [
    {device: "cpu", errors: []},
    {device: "cpu", backend: "cuda", model_check: "failed", errors: ["driver unavailable"]},
  ]);
  const verify = await prepareYoutubeAcceleration(f.options);
  await assert.rejects(verify(), /GPU 实测未通过.*driver unavailable/);
});

test("desktop installer upgrades a CPU runtime before dependencies and verifies GPU execution afterward", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "youtube-gpu-install-"));
  const runtime = new YoutubePythonRuntime();
  try {
    // Isolate fake package installation inside a real temporary virtualenv.
    const run = promisify(execFile);
    await run(process.platform === "win32" ? "python" : "python3", ["-m", "venv", "--without-pip", path.join(root, "python-env")]);
    const python = path.join(root, "python-env", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    const {stdout} = await run(python, ["-c", "import sysconfig; print(sysconfig.get_path('purelib'))"]);
    const site = stdout.trim();
    const trace = path.join(root, "pip-trace.jsonl");
    const installed = path.join(root, "gpu-installed");
    await mkdir(path.join(site, "pip"), {recursive: true});
    await writeFile(path.join(site, "pip", "__init__.py"), "");
    await writeFile(path.join(site, "pip", "__main__.py"), `import sys,json\nfrom pathlib import Path\nwith open(${JSON.stringify(trace)}, 'a') as output: output.write(json.dumps(sys.argv[1:]) + '\\n')\nif 'torch==fixture' in sys.argv: Path(${JSON.stringify(installed)}).touch()\n`);
    await mkdir(path.join(site, "demucs"));
    for (const file of ["demucs/__init__.py", "demucs/api.py", "numpy.py", "googleapiclient.py", "google_auth_oauthlib.py", "socks.py"])
      await writeFile(path.join(site, file), "");
    await mkdir(path.join(root, "app"));
    await writeFile(path.join(root, "app", "acceleration.py"), `import sys,json\nfrom pathlib import Path\nif '--plan' in sys.argv: result = {'backend':'cuda','index':'https://vendor.example/cu','packages':['torch==fixture']}\nelse: result = {'device':'cuda' if Path(${JSON.stringify(installed)}).exists() else 'cpu','backend':'cuda','errors':[],'model_check':'passed'}\nprint(json.dumps(result))\n`);
    await runtime.installDependencies({sourceDirectory: root, workingDirectory: root, pythonExecutable: python,
      mediaDirectories: [], settings: {proxy: "", paused: false}, netdisk: async () => null,
      saveSettings: () => {}, log: () => {}});
    const installs = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line) as string[]);
    assert.equal(installs.length, 2);
    assert.ok(installs[0]!.includes("torch==fixture"));
    assert.ok(installs[1]!.includes("-r"));
    assert.equal(runtime.status().installing, false);
    assert.equal(runtime.status().error, undefined);
  } finally {
    runtime.dispose();
    await rm(root, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
  }
});
