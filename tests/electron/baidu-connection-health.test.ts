import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { _electron } from "playwright";

const entry = path.resolve("dist-electron/main.js");

test("the title bar rechecks a brief interruption, reports a persistent outage and recovers", {
  skip: !existsSync(entry) || !["win32","darwin"].includes(process.platform), timeout: 60_000,
}, async t => {
  let responsive = true;
  const server = createServer((request,response) => {
    response.setHeader("Content-Type","application/json");
    if (request.url === "/json/version") return response.end(JSON.stringify({"User-Agent":"BaiduNetdisk"}));
    response.end(JSON.stringify([{id:"core", type:"page", title:"", url:"file:///core.asar/index.html#/",
      webSocketDebuggerUrl:"ws://127.0.0.1:" + port + "/core"}]));
  });
  const { WebSocketServer } = createRequire(path.resolve("packages/baidu-netdisk-automation/package.json"))("ws");
  const sockets = new WebSocketServer({server});
  sockets.on("connection", (socket: WebSocket) => {
    socket.onmessage = event => {
      const {id,method,params} = JSON.parse(String(event.data));
      if (!responsive || method !== "Runtime.evaluate") return socket.close();
      const value = params.expression.includes("getDownloadTasks") ? {ready:true} : null;
      socket.send(JSON.stringify({id,result:{result:{value}}}));
    };
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const port = (server.address() as {port:number}).port;
  t.after(async () => {
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const cache = path.resolve(".cache");
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(path.join(cache, "baidu-health-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  const bootstrap = path.join(directory, "bootstrap.mjs");
  await writeFile(bootstrap, `
    import { app } from "electron";
    app.setPath("userData", ${JSON.stringify(directory)});
    app.on("browser-window-created", (_, window) => {
      window.hide();
      window.webContents.setBackgroundThrottling(false);
    });
    const Store = (await import("electron-store")).default;
    const store = new Store({name:"global-app-config"});
    store.set("config.runDataRoot", ${JSON.stringify(path.join(directory, "runs"))});
    store.set("config.localMaterialRoot", ${JSON.stringify(path.join(directory, "materials"))});
    store.set("config.baiduNetdiskAutoConnectOnStartup", false);
    new Store({name:"baidu-netdisk-config"}).set("config.debugPort", "${port}");
    await import(${JSON.stringify(pathToFileURL(entry).href)});
  `);
  const app = await _electron.launch({
    executablePath: createRequire(import.meta.url)("electron"),
    args: [bootstrap],
    env: Object.fromEntries(Object.entries(process.env).filter(
      (pair): pair is [string, string] => pair[0] !== "ELECTRON_RUN_AS_NODE" && typeof pair[1] === "string",
    )),
  });
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const button = page.getByRole("button", { name: /^百度网盘：/ });
    const check = async (color: string, text: RegExp) => {
      await button.locator("svg.text-" + color + "-500").waitFor({timeout:12_000});
      assert.match(await button.innerText(), text);
    };
    await check("emerald", /网盘/);
    responsive = false;
    await check("amber", /重连中/);
    responsive = true;
    await check("emerald", /网盘/);
    responsive = false;
    await check("amber", /重连中/);
    await check("rose", /未连接/);
    responsive = true;
    await check("emerald", /网盘/);
    assert.doesNotMatch(await button.innerText(), /未连接|重连中/);
  } finally {
    await app.close();
  }
});
