import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { _electron } from "playwright";

const main = path.resolve("dist-electron/main.js");
const require = createRequire(import.meta.url);
test("Windows update cancellation owns failover and ignores late progress", {
  skip: process.platform !== "win32" || !existsSync(main), timeout: 45_000,
}, async () => {
  await mkdir(".cache", { recursive: true });
  const directory = await mkdtemp(path.resolve(".cache/update-cancel-"));
  const bootstrap = path.join(directory, "bootstrap.mjs");
  await writeFile(bootstrap, `
    import { app, net } from "electron";
    import { mkdirSync } from "node:fs";
    import { createRequire } from "node:module";
    const profile = ${JSON.stringify(path.join(directory, "profile"))};
    mkdirSync(profile);
    app.setPath("userData", profile);
    app.on("browser-window-created", (_, window) => window.hide());
    const Store = (await import("electron-store")).default;
    new Store({ name: "baidu-netdisk-config" }).set("config.executablePath", profile + "/missing.exe");
    const updater = createRequire(import.meta.url)("electron-updater").autoUpdater;
    const info = { version: "99.0.1", files: [], releaseDate: new Date().toISOString() };
    const progress = () => updater.emit("download-progress", { percent: 6, transferred: 31, total: 519, bytesPerSecond: 19 });
    const fixture = globalThis.updateFixture = { attempts: 0, cancels: 0, checks: 0, progress };
    net.fetch = async () => new Response("version: 99.0.1\\nsha512: test");
    net.isOnline = () => true;
    updater.setFeedURL = () => {};
    updater.checkForUpdates = async () => {
      fixture.checks++;
      updater.emit("checking-for-update");
      if (fixture.checks === 2) await new Promise(resolve => { fixture.resumeCheck = resolve; });
      updater.emit("update-available", info);
      return { isUpdateAvailable: true, updateInfo: info };
    };
    updater.downloadUpdate = token => new Promise((resolve, reject) => {
      fixture.attempts++;
      progress();
      token.onCancel(() => { fixture.cancels++; progress(); reject(new Error("cancelled")); });
      fixture.fail = () => reject(new Error("connection lost"));
      fixture.complete = () => { updater.emit("update-downloaded", info); resolve([]); };
    });
    await import(${JSON.stringify(pathToFileURL(main).href)});
  `);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const electron = await _electron.launch({ executablePath: require("electron"), args: [bootstrap], env });
  try {
    const page = await electron.firstWindow();
    await page.waitForSelector(".app-workspace");
    await electron.evaluate(({ app }) => Object.defineProperty(app, "isPackaged", { configurable: true, value: true }));
    const invoke = (action: string) => page.evaluate(action => window.ipcRenderer.invoke("app:update:" + action), action);
    await invoke("check");
    assert.equal((await invoke("status")).progress.percent, 6);
    await electron.evaluate(() => (globalThis as any).updateFixture.fail());
    await page.waitForFunction(async () => (await window.ipcRenderer.invoke("app:update:status")).retryAttempt === 1);
    const cancellation = invoke("download:cancel");
    await page.waitForFunction(async () => (await window.ipcRenderer.invoke("app:update:status")).state === "cancelling");
    const duplicate = invoke("download:cancel");
    await electron.evaluate(() => { const f = (globalThis as any).updateFixture; f.progress(); f.resumeCheck(); });
    assert.equal((await cancellation).state, "available");
    assert.equal((await duplicate).state, "available");
    await invoke("check");
    assert.equal(await electron.evaluate(() => (globalThis as any).updateFixture.attempts), 1);
    await page.evaluate(() => { location.hash = "/app/updates"; });
    const download = invoke("download");
    await page.waitForFunction(async () => (await window.ipcRenderer.invoke("app:update:status")).progress?.percent === 6);
    await electron.evaluate(() => (globalThis as any).updateFixture.fail());
    await page.waitForFunction(async () => {
      const status = await window.ipcRenderer.invoke("app:update:status");
      return status.retryAttempt === 1 && status.progress?.percent === 6;
    });
    await page.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal((await download).state, "available");
    await page.getByRole("button", { name: "下载", exact: true }).waitFor();
    await electron.evaluate(() => (globalThis as any).updateFixture.progress());
    const stopped = await invoke("download:cancel");
    assert.equal(stopped.state, "available");
    assert.equal(stopped.progress, undefined);
    assert.equal(await electron.evaluate(() => (globalThis as any).updateFixture.cancels), 1);
    const resumed = invoke("download");
    await page.waitForFunction(async () => (await window.ipcRenderer.invoke("app:update:status")).state === "downloading");
    await electron.evaluate(() => (globalThis as any).updateFixture.complete());
    assert.equal((await resumed).state, "downloaded");
    assert.equal((await invoke("download:cancel")).state, "downloaded");
  } finally {
    await electron.close();
    await rm(directory, { force: true, recursive: true });
  }
});
