import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { allowedYoutubeRequest, YoutubePythonRuntime, type YoutubeSettings } from "../src/index.js";

test("a legacy Python ready message without pipe support never reports successful startup", async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),"youtube-unreachable-bridge-"));
  const server=createServer();
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const port=(server.address() as {port:number}).port;
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  const runtime=new YoutubePythonRuntime();
  try{
    await mkdir(path.join(directory,"source","app"),{recursive:true});
    await writeFile(path.join(directory,"source","app","desktop_bridge.py"),
      `import json,sys\nsys.stdin.readline()\nprint(json.dumps({'kind':'ready','port':${port}}),flush=True)\nsys.stdin.read()\n`);
    await assert.rejects(runtime.start({sourceDirectory:path.join(directory,"source"),workingDirectory:path.join(directory,"work"),
      pythonExecutable:process.platform==="win32"?"python":"python3",mediaDirectories:[],settings:{proxy:"",paused:true},
      netdisk:async()=>null,saveSettings:()=>{},log:()=>{}}),/后台版本不匹配/);
    assert.equal(runtime.status().running,false);
    assert.equal(runtime.status().starting,false);
    assert.match(runtime.status().error!,/后台版本不匹配/);
    await assert.rejects(runtime.request("/api/tasks"),/请先启动/);
  }finally{await runtime.stop();await rm(directory,{recursive:true,force:true});}
});

test("request routes reject external URLs and path traversal", () => {
  for (const route of [
    "https://example.com/api/tasks",
    "/api/tasks/../../storage",
    "/api/service/stop",
    "/api/storage/cleanup",
    "/api/tasks?x=1",
  ]) {
    assert.equal(allowedYoutubeRequest(route, true), false);
    assert.equal(allowedYoutubeRequest(route, false), false);
  }
  assert.equal(allowedYoutubeRequest("/api/tasks/0123-abcd/pause", true), true);
  for (const action of ["check", "start", "save", "cancel", "forget"]) {
    assert.equal(allowedYoutubeRequest(`/api/accounts/default/browser/${action}`, true), true);
    assert.equal(allowedYoutubeRequest(`/api/accounts/default/browser/${action}`, false), false);
  }
  assert.equal(allowedYoutubeRequest("/api/accounts/default/browser/export", true), false);
  for (const action of ["import", "export"])
    assert.equal(allowedYoutubeRequest(`/api/accounts/default/browser/${action}`, true), false);
});

test(
  "actual Python bridge owns lifecycle and uses parent Netdisk/config callbacks",
  { timeout: 30000 },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "dramabridge-youtube-test-"));
    const runtime = new YoutubePythonRuntime();
    const calls: string[] = [],
      settings: Partial<YoutubeSettings>[] = [],
      logs: string[] = [];
    const options = {
      sourceDirectory: fileURLToPath(new URL("../python", import.meta.url)),
      workingDirectory: directory,
      pythonExecutable: process.platform === "win32" ? "python" : "python3",
      mediaDirectories: [],
      settings: { proxy: "", paused: true },
      netdisk: async ({ path: route }: { path: string }) => {
        calls.push(route);
        return { ready: true };
      },
      saveSettings: (value: Partial<YoutubeSettings>) => {
        settings.push(value);
      },
      log: (line: string) => logs.push(line),
    };
    try {
      const inspection = (await runtime.inspectEnvironment(options)) as { python: string };
      assert.equal(typeof inspection.python, "string");
      assert.equal(runtime.status().running, false);
      assert.equal(runtime.status().startedAt, undefined);
      const beforeStart = Date.now();
      await runtime.start(options);
      assert.equal(runtime.status().running, true, logs.join("\n"));
      const startedAt = runtime.status().startedAt;
      assert.ok(startedAt && startedAt >= beforeStart && startedAt <= Date.now());
      await runtime.start(options);
      assert.equal(runtime.status().startedAt, startedAt);
      const initial = await runtime.request<{ tasks: unknown[]; settings: YoutubeSettings }>(
        "/api/tasks",
      );
      assert.deepEqual(initial.tasks, []);
      assert.equal(initial.settings.proxy, "");
      await runtime.request("/api/status");
      assert.deepEqual(calls, ["/baidu-netdisk/status"]);
      await runtime.request("/api/settings", { proxy: "http://127.0.0.1:7890", paused: true });
      assert.equal(settings.at(-1)?.proxy, "http://127.0.0.1:7890");
      const account = await runtime.request<{ id: string }>("/api/accounts", {
        name: "Test channel",
      });
      assert.match(account.id, /^[a-f0-9]{32}$/);
      const environment = await runtime.request<{ python: string; ready: boolean }>(
        "/api/environment",
      );
      assert.equal(typeof environment.ready, "boolean");
      if (!environment.ready)
        await assert.rejects(
          runtime.request("/api/tasks", {
            resourceName: "test",
            shareText: "https://pan.baidu.com/s/test",
            noUpload: true,
          }),
          /环境尚未就绪/,
        );
      await assert.rejects(runtime.request("/api/storage/cleanup", {}));
      await runtime.stop();
      assert.equal(runtime.status().running, false);
      assert.equal(runtime.status().startedAt, undefined);
      const beforeRestart = Date.now();
      await runtime.start(options);
      assert.ok(runtime.status().startedAt! >= beforeRestart);
      const accounts = await runtime.request<{ accounts: { id: string }[] }>("/api/accounts");
      assert.ok(accounts.accounts.some((item) => item.id === account.id));
      assert.equal(
        (await runtime.request<{ settings: YoutubeSettings }>("/api/tasks")).settings.proxy,
        "",
        "configuration must come from Electron, not Python SQLite",
      );
    } finally {
      await runtime.stop();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
