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

test("Taobao IPC posts all three status codes and seven-day content views to separate endpoints", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const files = {
    plays: await file([["合集ID", "合集内容查看次数", "合集流查看次数"], ["001", 52, 7]]),
  };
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
      new Store({ name: "taobao-drama-config" }).set("config.apiBaseUrl", "http://127.0.0.1:1");
      const { request } = globalThis.require("playwright");
      request.newContext = async () => ({
        async dispose() {},
        async storageState() { return { cookies: [{ name: "_m_h5_tk", value: "test_1", domain: ".taobao.com" }] }; },
        async get(url: string) {
          const name = new URL(url).searchParams.get("api");
          if (!name) return { ok() { return true; }, async dispose() {}, async body() { return Buffer.from(files.plays, "base64"); } };
          let model;
          if (name.endsWith(".list.query")) {
            const base = { type: 3, title: "示例", contentCount: 10, recordStatus: 2, auditStatus: 2 };
            model = { pageIndex: 1, totalCount: 2, pageCount: 1, data: [
              { collectionInfo: { ...base, collectionId: "001", status: 2 } },
              { collectionInfo: { ...base, collectionId: "002", status: 1 } },
            ] };
          } else if (name.endsWith("meta.data")) {
            model = { timeRanges: [{ timeRangeType: "7", timeRangeEnd: "20261220" }] };
          } else if (name.endsWith("task.create")) model = { taskId: 1 };
          else model = { taskId: 1, status: 2, fileUrl: "https://guangguang-creator.oss-cn-zhangjiakou.aliyuncs.com/report.xlsx" };
          return {
            ok() { return true; }, async dispose() {},
            async text() { return JSON.stringify({ ret: ["SUCCESS::OK"], data: { success: true, model } }); },
          };
        },
      });
      let listReceived = false;
      globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/b/auth/login") return Response.json({ message: "OK", data: { tokenName: "Authorization", tokenValue: "test" } });
        const body = JSON.parse(String(init?.body));
        if (body.accountId !== "demo" || new Headers(init?.headers).get("Authorization") !== "test") throw new Error("invalid auth");
        if (path === "/api/b/taobao/collection/dramas") {
          const [online, inactive] = body.dramas;
          listReceived = online.seriesId === "001" && online.status === 2 && online.auditStatus === 2
            && online.recordStatus === 2 && online.isOnline === true && inactive.isOnline === false;
        } else if (path !== "/api/b/taobao/collection/playbacks" || !listReceived
          || body.startDate !== "2026-12-14" || body.endDate !== "2026-12-20" || body.metric !== "consumePv"
          || body.playbacks[0].playCount !== 52 || body.playbacks[0].collectionConsumePv !== 7) {
          throw new Error("invalid collection detail");
        }
        return Response.json({ code: 0, data: true });
      };
    }, files);
    const result = await page.evaluate(async () => {
      const { ipcRenderer } = window as unknown as IpcWindow;
      await ipcRenderer.invoke("taobao-drama:collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null });
      return ipcRenderer.invoke("taobao-drama:collection:run", "demo");
    });
    assert.equal(result.onlineCount, 1);
    assert.equal(result.dramaCount, 2);
    assert.equal(result.playbackCount, 1);
  } finally {
    await app.close();
  }
});
