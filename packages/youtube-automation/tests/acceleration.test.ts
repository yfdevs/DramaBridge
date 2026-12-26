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

test("failed model verification remains visible", async () => {
  const f = fixture({backend: "cuda", packages: ["torch==vendor-version"]}, [
    {device: "cpu", errors: []},
    {device: "cpu", backend: "cuda", model_check: "failed", errors: ["driver unavailable"]},
  ]);
  const verify = await prepareYoutubeAcceleration(f.options);
  await assert.rejects(verify(), /运行时实测未通过.*driver unavailable/);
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

test("GPU install or kernel failures allow verified CPU separation", async () => {
  for (const installFails of [false, true]) {
    const cpu = {device: "cpu", backend: "cpu", torch_available: true, errors: ["未检测到 CUDA"]};
    const f = fixture({backend: "cuda", packages: ["torch==fixture"]}, [cpu, cpu]);
    if (installFails) f.options.networkExecute = async () => { throw new Error("download failed"); };
    await (await prepareYoutubeAcceleration(f.options))();
    assert.match(f.logs.join(" "), /实际设备：cpu.*未检测到 CUDA.*通过 CPU 运算检查/);
  }
});

test("cancelling GPU installation stops dependency preparation", async () => {
  const f = fixture({backend: "cuda", packages: ["torch==fixture"]}, [{device: "cpu", errors: []}]);
  const controller = new AbortController();
  f.options.networkExecute = async () => { controller.abort(new Error("cancelled")); throw new Error("download failed"); };
  await assert.rejects(prepareYoutubeAcceleration({...f.options, signal: controller.signal}), /cancelled/);
});

test("managed Windows startup verifies isolated CUDA, reuses it and falls back without touching CPU", {
  skip: process.platform !== "win32", timeout: 30000,
}, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "youtube-cuda-start-"));
  const runtime = new YoutubePythonRuntime();
  const sourceDirectory = path.join(root, "source");
  const options = {
    sourceDirectory, workingDirectory: root, pythonExecutable: "", mediaDirectories: [],
    settings: {proxy: "", paused: true}, netdisk: async () => null, saveSettings: () => {}, log: () => {},
  };
  try {
    const run = promisify(execFile);
    await run("python", ["-m", "venv", "--without-pip", path.join(root, "python-env")]);
    const site = path.join(root, "python-env", "Lib", "site-packages");
    const app = path.join(sourceDirectory, "app");
    await mkdir(app, {recursive: true});
    await mkdir(path.join(site, "pip"));
    await writeFile(path.join(site, "pip", "__init__.py"), "");
    await writeFile(path.join(site, "torch.py"), "device='cpu'");
    const trace = path.join(root, "downloads");
    await writeFile(path.join(site, "pip", "__main__.py"), `
import sys
from pathlib import Path
assert 'torch==2.11.0+cu128' in sys.argv
target=Path(sys.argv[sys.argv.index('--target')+1])/'torch'
target.mkdir(parents=True)
(target/'__init__.py').write_text("device='cuda'")
with open(${JSON.stringify(trace)},'a') as f: f.write('1')
`);
    await writeFile(path.join(app, "acceleration.py"), `
import sys,json,torch
from pathlib import Path
flag=Path(__file__).with_name('policy').read_text()
if '--plan' in sys.argv:
    result={'backend':'cpu'} if flag=='cpu' else {'backend':'cuda','index':'https://vendor.example/cu128','packages':['torch==2.11.0+cu128']}
else:
    device='cpu' if flag=='fail' else torch.device
    result=dict(device=device,backend=device,torch_available=True,errors=[],model_check='failed' if flag=='fail' else 'passed')
print(json.dumps(result))
`);
    await writeFile(path.join(app, "desktop_bridge.py"), `
import json,sys,torch
sys.stdin.readline()
print(json.dumps(dict(kind='ready',port=1,apiTransport='stdio-v1')),flush=True)
for line in sys.stdin:
    request=json.loads(line)
    if request['kind']=='stop': break
    print(json.dumps({'kind':'api-result','status':200,'value':torch.device,'id':request['id']}),flush=True)
`);
    for (const policy of ["cpu", "cuda", "cuda", "fail", "cuda"]) {
      await writeFile(path.join(app, "policy"), policy);
      await runtime.start(options);
      assert.equal(await runtime.request("/api/environment"), policy === "cuda" ? "cuda" : "cpu");
      assert.equal(Boolean(runtime.status().accelerationWarning), policy === "fail");
      await runtime.stop();
    }
    assert.equal(await readFile(trace, "utf8"), "1");
    assert.equal(await readFile(path.join(site, "torch.py"), "utf8"), "device='cpu'");
  } finally {
    await runtime.stop();
    await rm(root, {recursive: true, force: true, maxRetries: 3});
  }
});
