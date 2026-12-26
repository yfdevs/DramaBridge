import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

async function file(rows: (string | number)[][]) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("明细").addRows(rows);
  return Buffer.from(await book.xlsx.writeBuffer()).toString("base64");
}

test("iQiyi IPC posts comic projects and original cumulative rows to separate endpoints", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const files = {
    projects: await file([["项目id", "项目标题", "项目状态"], ["001", "示例", "审核不上线"]]),
    plays: await file([["合集名称", "展现量", "播放量", "评论量", "点赞量"], ["同名", 5, 2, 0, 0], ["同名", 9, 7, 0, 1]]),
  };
  const { launch, directory } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    await app.evaluate(({ safeStorage }, files) => {
      const { default: Store } = globalThis.require("electron-store") as typeof import("electron-store");
      const config = new Store({ name: "global-app-config" });
      config.set("config.collectionBaseUrl", "http://127.0.0.1:9091");
      config.set("config.collectionUsername", "demo");
      config.set("config.collectionPasswordCiphertext", safeStorage.encryptString("test").toString("base64"));
      new Store({ name: "iqiyi-drama-config" }).set("config.apiBaseUrl", "http://127.0.0.1:1");
      const { request } = globalThis.require("playwright");
      request.newContext = async () => ({
        async dispose() {},
        async get(url: string) {
          if (url.endsWith("/listNew")) return {
            ok() { return true; }, async dispose() {},
            async json() { return { code: 0, data: { pageNo: 1, pageSize: 2500, total: 1, list: [{ id: "001", projectStatus: 3, offlineReason: "内容重复" }] } }; },
          };
          return {
            ok() { return true; }, async dispose() {},
            async body() { return Buffer.from(url.endsWith("exportNew") ? files.projects : files.plays, "base64"); },
          };
        },
      });
      let listReceived = false;
      globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/b/auth/login") return Response.json({ message: "OK", data: { tokenName: "Authorization", tokenValue: "test" } });
        const body = JSON.parse(String(init?.body));
        if (body.accountId !== "demo" || new Headers(init?.headers).get("Authorization") !== "test") throw new Error("invalid auth");
        if (path === "/api/b/iqiyi/collection/dramas") {
          listReceived = body.dramas[0].projectId === "001" && body.dramas[0].contentType === "漫剧"
            && body.dramas[0].failureReason === "内容重复" && !("offlineReason" in body.dramas[0])
            && body.dramas[0].projectStatus === 3 && body.dramas[0].projectStatusName === "审核不上线";
        } else if (path !== "/api/b/iqiyi/collection/playbacks" || !listReceived || !body.asOfDate
          || body.metric !== "cumulative" || body.playbacks.length !== 2 || body.playbacks[0].playCount !== 2
          || body.playbacks[1].playCount !== 7 || "failureReason" in body.playbacks[0] || "daily" in body.playbacks[0]) {
          throw new Error("invalid cumulative report");
        }
        return Response.json({ code: 0, data: true });
      };
    }, files);
    const result = await page.evaluate(async () => {
      const { ipcRenderer } = window as unknown as IpcWindow;
      await ipcRenderer.invoke("iqiyi-drama:collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null });
      return ipcRenderer.invoke("iqiyi-drama:collection:run", "demo");
    });
    assert.equal(result.dramaCount, 1);
    assert.equal(result.playbackCount, 2);
    const filePath = path.join(directory, "漫剧.json");
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
      globalThis.fetch = async () => { throw Error("导出不允许请求采集后台"); };
      const Store = globalThis.require("electron-store").default;
      new Store({ name: "global-app-config" }).set("config.collectionBaseUrl", "invalid");
    }, filePath);
    const exportJson = () => page.evaluate(() =>
      (window as unknown as IpcWindow).ipcRenderer.invoke("iqiyi-drama:collection:export-json", "demo"));
    assert.deepEqual(await exportJson(), { filePath, dramaCount: 1, playbackCount: 2 });
    const data = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(data.accountId, "demo");
    assert.equal(data.accountName, "示例");
    assert.equal(data.asOfDate, result.asOfDate);
    assert.equal(data.metric, "cumulative");
    assert.equal(data.dramas[0].projectId, "001");
    assert.deepEqual(data.playbacks.map((row: { playCount: number }) => row.playCount), [2, 7]);
    await app.evaluate(({ dialog }) => {
      dialog.showSaveDialog = async () => ({ canceled: true, filePath: "" });
    });
    assert.equal(await exportJson(), null);
  } finally {
    await app.close();
  }
});

test("manual collection waits for verified QR login, closes its window and recovers a missing snapshot silently", {
  skip: !existsSync(desktopEntry), timeout: 45_000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const fixture = await app.evaluateHandle(({ safeStorage }) => {
      const { default: Store } = globalThis.require("electron-store");
      const settings = new Store({ name: "global-app-config" });
      settings.set("config.collectionBaseUrl", "http://127.0.0.1:1");
      settings.set("config.collectionUsername", "demo");
      settings.set("config.collectionPasswordCiphertext", safeStorage.encryptString("test").toString("base64"));
      const { chromium, request } = globalThis.require("playwright");
      const launch = chromium.launchPersistentContext.bind(chromium);
      const state = { visible: [] as boolean[], checked: 0, backend: 0, missing: true,
        context: undefined as import("playwright").BrowserContext | undefined };
      const { probe } = { async probe() {
        state.checked++;
        return { ok() { return true; }, async dispose() {}, async json() {
          return { code: 0, data: { pageNo: 1, pageSize: 1, total: 0, list: [] } };
        } };
      } };
      chromium.launchPersistentContext = async (dir: string, opts: { headless: boolean }) => {
        const ctx = await launch(dir, { headless: true, offline: true, channel: "chromium" });
        state.visible.push(!opts.headless);
        state.context = ctx;
        await ctx.route("**/*", (route: import("playwright").Route) => route.fulfill({
          contentType: "text/html; charset=utf-8", body: "<body>请扫码登录</body>",
        }));
        ctx.request.get = async () => { state.missing = false; return probe(); };
        return ctx;
      };
      request.newContext = async ({ storageState }: { storageState: string | { cookies: { name: string }[] } }) => {
        if (typeof storageState === "string" ? state.missing : !storageState.cookies.some(c => c.name === "valid")) {
          throw Error("missing");
        }
        return { get: probe, async dispose() {} };
      };
      globalThis.fetch = async input => {
        if (String(input).startsWith("http://127.0.0.1:1/api/b/")) state.backend++;
        return Response.json({ msg: "已验证平台登录，测试到此停止" }, { status: 403 });
      };
      return state;
    });
    const invoke = (method: string, ...args: unknown[]) => page.evaluate(({ method, args }) =>
      (window as unknown as IpcWindow).ipcRenderer.invoke("iqiyi-drama:" + method, ...args), { method, args });
    await invoke("collection-accounts:add", { accountId: "demo", accountName: "示例" });
    const run = () => assert.rejects(invoke("collection:run", "demo"), /已验证平台登录/);
    const first = run(); void first.catch(() => undefined);
    for (let i = 0; i < 80 && !await fixture.evaluate(s => !!s.context); i++) await page.waitForTimeout(100);
    assert.deepEqual(await fixture.evaluate(s => [s.visible, s.backend]), [[true], 0]);
    await fixture.evaluate(async s => {
      await s.context!.pages()[0].getByText("请扫码登录").waitFor({ timeout: 6000 });
      await s.context!.addCookies([{ domain: "creator.iqiyi.com", path: "/", name: "valid", value: "yes",
        expires: Date.now() / 1000 + 3600 }]);
      await s.context!.pages()[0].evaluate(() => { document.body.innerText = "退出登录"; });
    });
    await first;
    assert.deepEqual(await fixture.evaluate(s => [s.checked, s.backend, s.context!.pages().length]), [1, 1, 0]);
    await run();
    assert.deepEqual(await fixture.evaluate(s => [s.visible, s.backend]), [[true, false], 2]);
    await run();
    assert.deepEqual(await fixture.evaluate(s => [s.visible, s.backend]), [[true, false], 3]);
    assert.deepEqual(await invoke("collection-accounts:status"), [{ accountId: "demo", active: false, state: "logged-in" }]);
    await invoke("collection-accounts:login", "demo");
    await fixture.evaluate(async s => {
      const tab = s.context!.pages()[0];
      await tab.getByText("请扫码登录").waitFor();
      await tab.evaluate(() => { document.body.innerText = ""; });
      await s.context!.addCookies([{ domain: "creator.iqiyi.com", path: "/", name: "valid", value: "yes" }]);
    });
    await run();
    assert.deepEqual(await invoke("collection-accounts:status"), [{ accountId: "demo", active: true, state: "logged-in" }]);
    await fixture.evaluate(s => s.context!.pages()[0].evaluate(() => { document.body.innerText = "请扫码登录"; }));
    assert.deepEqual(await invoke("collection-accounts:status"), [{ accountId: "demo", active: true, state: "login-required" }]);
    await fixture.evaluate(s => s.context!.close());
    await fixture.dispose();
  } finally {
    await app.close();
  }
});
