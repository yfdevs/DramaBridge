import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("Weibo IPC submits album codes and the dated CSV to separate endpoints", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    await app.evaluate(({ safeStorage }) => {
      const { default: Store } = globalThis.require("electron-store") as typeof import("electron-store");
      const config = new Store({ name: "global-app-config" });
      config.set("config.collectionBaseUrl", "http://127.0.0.1:9091");
      config.set("config.collectionUsername", "demo");
      config.set("config.collectionPasswordCiphertext", safeStorage.encryptString("test").toString("base64"));
      new Store({ name: "weibo-drama-config" }).set("config.apiBaseUrl", "http://127.0.0.1:1");
      const { request } = globalThis.require("playwright");
      request.newContext = async () => ({
        async dispose() {},
        async get(url: string, options: { params: { export?: number } }) {
          const body = options.params.export === 1
            ? "合集ID,合集名称,作者UID,播放量,转发数,评论数,点赞数\n123,示例,456,789,1,2,3"
            : JSON.stringify({ status: 0, data: url.endsWith("/creator/album/list")
              ? { page: 1, page_size: 500, total: 1, list: [
                { id: 7, cluster_id: "123", name: "示例", total_num: 10, pub_uid: 456, status: 6 },
              ] }
              : { total: 1, end_date: "2026-12-21" } });
          return { ok() { return true; }, async dispose() {}, async body() { return Buffer.from(body); } };
        },
      });
      let received = false;
      globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/b/auth/login") return Response.json({ message: "OK", data: { tokenName: "Authorization", tokenValue: "test" } });
        const body = JSON.parse(String(init?.body));
        if (body.accountId !== "demo" || new Headers(init?.headers).get("Authorization") !== "test") throw new Error("invalid auth");
        if (path === "/api/b/weibo/collection/dramas") {
          const row = body.dramas[0];
          received = row.seriesId === "123" && row.status === 6 && row.isOnline === true;
        } else if (path !== "/api/b/weibo/collection/playbacks" || !received || body.asOfDate !== "2026-12-21"
          || body.metric !== "vv" || body.playbacks[0].playCount !== 789 || body.playbacks[0].seriesId !== "123") {
          throw new Error("invalid playback");
        }
        return Response.json({ code: 0, data: true });
      };
    });
    const result = await page.evaluate(async () => {
      const { ipcRenderer } = window as unknown as IpcWindow;
      await ipcRenderer.invoke("weibo-drama:collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null });
      return ipcRenderer.invoke("weibo-drama:collection:run", "demo");
    });
    assert.equal(result.seriesCount, 1);
    assert.equal(result.playbackCount, 1);
    assert.equal(result.asOfDate, "2026-12-21");
  } finally {
    await app.close();
  }
});
