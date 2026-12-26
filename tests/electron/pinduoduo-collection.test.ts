import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("Pinduoduo sends separate lists with a shared batch and no online flag", {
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
      config.set("config.backendBaseUrl", "http://127.0.0.1:1");
      const { request } = globalThis.require("playwright");
      request.newContext = async () => ({
        async dispose() {},
        async post(url: string) {
          const result = url.endsWith("list_signed_anchors")
            ? { page: 1, page_size: 10, total: 1, model: [{ anchor_uid: 42 }] }
            : url.endsWith("topic/list")
              ? { total_count: 1, has_more: false, topic_list: [{ topic_id: 7, title: "示例", plan_count: 4, status: 1 }] }
              : { total: 1, list: [{ topic_id: 7, title: "示例", total_view_count: 0 }] };
          return {
            ok() { return true; }, async dispose() {},
            async json() { return { success: true, result }; },
          };
        },
      });
      let batchId = "";
      globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/b/auth/login") return Response.json({ message: "OK", data: { tokenName: "Authorization", tokenValue: "test" } });
        const body = JSON.parse(String(init?.body));
        if (body.accountId !== "demo" || new Headers(init?.headers).get("Authorization") !== "test") throw new Error("invalid auth");
        if (path === "/api/b/pinduoduoDramaRpa/collection/dramas") {
          const row = body.dramas[0];
          if (row.anchorUid !== "42" || row.seriesId !== "7" || row.status !== 1 || "isOnline" in row) throw new Error("invalid drama");
          batchId = body.batchId;
        } else if (path !== "/api/b/pinduoduoDramaRpa/collection/playbacks" || !batchId || body.batchId !== batchId
          || body.metric !== "total_view_count" || body.playbacks[0].playCount !== 0 || body.playbacks[0].seriesId !== "7") {
          throw new Error("invalid playback");
        }
        return Response.json({ code: 0, data: true });
      };
    });
    const result = await page.evaluate(async () => {
      const { ipcRenderer } = window as unknown as IpcWindow;
      await ipcRenderer.invoke("pinduoduo-drama:collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null });
      return ipcRenderer.invoke("pinduoduo-drama:collection:run", "demo");
    });
    assert.equal(result.dramaCount, 1);
    assert.equal(result.playbackCount, 1);
    assert.equal(result.creatorCount, 1);
  } finally {
    await app.close();
  }
});
