import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import ExcelJS from "exceljs";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

async function file(rows: (string | number)[][]) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("明细").addRows(rows);
  return Buffer.from(await book.xlsx.writeBuffer()).toString("base64");
}

test("Huolong IPC uses the current inbox task and renews an expired link before posting both lists", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const files = await file([["专辑名称", "发布时间", "专辑播放量"], ["示例", "2026-12-20 09:18", "0"]]);
  const { launch } = await isolatedDesktop(t);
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
      new Store({ name: "tencent-huolong-drama-config" }).set("config.apiBaseUrl", "http://127.0.0.1:1");
      const { request, chromium } = globalThis.require("playwright");
      request.newContext = async () => ({ async dispose() {}, async storageState() { return {}; } });
      let name = "", links = 0, route = "", visits = 0;
      const api = {
        async fetch(url: string, options: { data?: { file_name: string; task_id: string } }) {
          const endpoint = new URL(url).pathname.split("/").pop();
          let data: unknown;
          if (endpoint === "GetList" && visits === 2) {
            data = { list: [] };
          } else if (endpoint === "GetList" && !new URL(url).searchParams.has("shelf_status")) {
            data = { pagination: { page: 1, page_size: 20, total: 1 }, list: [{
              cid: "cid1", title: "示例", video_num: 10, total_episode: 10,
              shelf_status: { status: 4 }, verify_status: { status: 101 },
            }] };
          } else if (endpoint === "QueryKairosCidDataList") data = { pagination: { total: 1 } };
          else if (endpoint === "Download" && options.data?.file_name) {
            if (name || visits !== 6) throw Error("expected one export after login check and both page retries");
            name = options.data.file_name;
            data = { body: null };
          } else if (endpoint === "GetInboxList" && name) {
            data = { messages: [{ data: { appid: "data_center_download", extData: { body: name, task_id: "new" } } }] };
          } else if (endpoint === "QueryAsyncDownloadUrl" && options.data?.task_id === "new") {
            data = { url: "https://mp.v.qq.com/file?link=" + ++links };
          } else throw new Error("Unexpected request");
          return { ok() { return true; }, async json() { return { code: 0, data }; }, async dispose() {} };
        },
        async get(url: string) {
          return {
            ok() { return true; }, async dispose() {},
            async body() { return url.endsWith("=2") ? Buffer.from(files, "base64") : Buffer.from("expired"); },
          };
        },
      };
      chromium.launch = async (options: { channel?: string; headless?: boolean }) => {
        if (options.channel !== "chromium" || !options.headless) throw Error("expected bundled headless Chromium");
        return {
          async close() {},
          async newPage() {
            return {
              isClosed() { return false; },
              async goto(url: string) { route = url; visits++; },
              context() { return { request: api, async cookies() { return []; } }; },
              async waitForRequest() {
                if (visits % 2 === 0) throw Error("simulated script timeout");
                return { url() { return "https://access.v.qq.com/" + (route.includes("analysis")
                  ? "QueryKairosCidDataList" : "GetList?shelf_status=4"); } };
              },
            };
          },
        };
      };
      let listReceived = false;
      globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/b/auth/login") return Response.json({ message: "OK", data: { tokenName: "Authorization", tokenValue: "test" } });
        const body = JSON.parse(String(init?.body));
        if (body.accountId !== "demo" || new Headers(init?.headers).get("Authorization") !== "test") throw new Error("invalid auth");
        if (path === "/api/b/tencent/collection/dramas") {
          listReceived = body.dramas[0].seriesId === "cid1" && body.dramas[0].isOnline === true;
        } else if (path !== "/api/b/tencent/collection/playbacks" || !listReceived || links !== 2
          || body.playbacks[0].playCount !== 0 || "seriesId" in body.playbacks[0]) {
          throw new Error("invalid report");
        }
        return Response.json({ code: 0, data: true });
      };
    }, files);
    const result = await page.evaluate(async () => {
      const { ipcRenderer } = window as unknown as IpcWindow;
      await ipcRenderer.invoke("tencent-huolong-drama:collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null });
      return ipcRenderer.invoke("tencent-huolong-drama:collection:run", "demo");
    });
    assert.equal(result.albumCount, 1);
    assert.equal(result.playbackCount, 1);
  } finally {
    await app.close();
  }
});
