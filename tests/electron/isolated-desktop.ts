import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { _electron } from "playwright";

export const desktopEntry = path.resolve("dist-electron/main.js");
export type IpcWindow = Window & { ipcRenderer: import("electron").IpcRenderer };

export async function isolatedDesktop(t: TestContext, { checkBaiduStartup = false } = {}) {
  const cache = path.resolve(".cache");
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(path.join(cache, "desktop-settings-"));
  t.after(async () => {
    assert.equal(path.dirname(directory), cache);
    assert.ok(path.basename(directory).startsWith("desktop-settings-"));
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const bootstrap = path.join(directory, "bootstrap.mjs");
  await writeFile(bootstrap, `
    import { app } from "electron";
    import { Server } from "node:http";
    // Give each test its own loopback MCP endpoint even when the real app is open.
    const listen = Server.prototype.listen;
    Server.prototype.listen = function(port, host, ...args) {
      if (port === 18440 && host === "0.0.0.0") return listen.call(this, 0, "127.0.0.1", ...args);
      return listen.apply(this, arguments);
    };
    const directory = ${JSON.stringify(directory)};
    app.setPath("userData", directory);
    app.on("browser-window-created", (_, window) => {
      window.hide();
      window.webContents.setBackgroundThrottling(false);
    });
    const Store = (await import("electron-store")).default;
    const settings = new Store({ name: "global-app-config" });
    settings.set("config.runDataRoot", directory + "/runs");
    settings.set("config.localMaterialRoot", directory + "/materials");
    settings.set("config.backendBaseUrl", "http://127.0.0.1:1");
    ${checkBaiduStartup ? "" : 'settings.set("config.baiduNetdiskAutoConnectOnStartup", false);'}
    // Prevent the startup check from launching or restarting a real installation.
    const baidu = new Store({ name: "baidu-netdisk-config" });
    baidu.set("config.executablePath", directory + "/missing.exe");
    baidu.set("config.debugPort", "65531");
    await import(${JSON.stringify(pathToFileURL(desktopEntry).href)});
  `);
  const env = Object.fromEntries(Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[0] !== "ELECTRON_RUN_AS_NODE" && typeof entry[1] === "string",
  ));
  return {
    directory,
    launch: () => _electron.launch({
      executablePath: createRequire(import.meta.url)("electron"), args: [bootstrap], env,
    }),
  };
}
