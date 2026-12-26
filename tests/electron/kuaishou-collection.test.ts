import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import ExcelJS from "exceljs";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("Kuaishou imports dramas then playbacks separately and identifies partial success", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("短剧").addRows([
    ["短剧信息", "审核状态", "上架状态", "总集数", "内容类型"],
    ["示例\nID：123", "发布成功", "已上架", 1, "漫剧"],
    ["无日报\nID：456", "待提交", "已下架", 0, "漫剧"],
  ]);
  const { launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    await app.evaluate(({ safeStorage }, file) => {
      const { default: Store } = globalThis.require("electron-store") as typeof import("electron-store");
      const config = new Store({ name: "global-app-config" });
      config.set("config.collectionBaseUrl", "http://127.0.0.1:9091");
      config.set("config.collectionUsername", "demo");
      config.set("config.collectionPasswordCiphertext", safeStorage.encryptString("test").toString("base64"));
      new Store({ name: "kuaishou-drama-config" }).set("config.apiBaseUrl", "http://127.0.0.1:1");
      const { request } = globalThis.require("playwright");
      const context = {
        async dispose() {},
        async post(url: string, { data }: { data: { startDate: string; endDate: string } }) {
          if (url.endsWith("/content/query/list")) return {
            ok() { return true; }, async dispose() {},
            async json() { return { result: 1, data: { data: [] } }; },
          };
          if (url.endsWith("/enum/suggest")) return {
            ok() { return true; }, async dispose() {},
            async json() { return { result: 1, data: { enumMap: {
              seriesStatus: { 1: "已上架", 2: "已下架" }, seriesAuditStatus: { 1: "待提交", 4: "发布成功" },
            } } }; },
          };
          const list = url.endsWith("/list/download/content");
          return {
            ok() { return true; }, async dispose() {},
            headers() { return { "content-type": list ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "text/csv" }; },
            async body() {
              return list ? Buffer.from(file, "base64") :
                Buffer.from("日期,短剧名称,视频-播放数\n" + data.startDate + ",报表剧名,4\n" + data.endDate + ",报表剧名,5");
            },
          };
        },
      };
      request.newContext = async () => context;
      let step = 0;
      globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/b/auth/login") return Response.json({ message: "OK", data: { tokenName: "Authorization", tokenValue: "test" } });
        const body = JSON.parse(String(init?.body));
        if (body.accountId !== "demo" || new Headers(init?.headers).get("Authorization") !== "test") {
          throw new Error("invalid import");
        }
        step++;
        if (step % 2 === 1) {
          if (path !== "/api/b/kuaishou/collection/dramas" || body.dramas.length !== 2
            || body.dramas[0].seriesId !== "123" || body.dramas[0].seriesStatus !== 1
            || body.dramas[0].seriesAuditStatus !== 4 || "playCount" in body.dramas[0] || "daily" in body.dramas[0] || "startDate" in body) {
            throw new Error("invalid drama snapshot");
          }
        } else {
          if (path !== "/api/b/kuaishou/collection/playbacks" || !body.startDate || !body.endDate
            || "dramas" in body || body.playbacks.length !== 1 || "seriesId" in body.playbacks[0]
            || body.playbacks[0].seriesName !== "报表剧名"
            || body.playbacks[0].playCount !== 9 || body.playbacks[0].daily.length !== 2) {
            throw new Error("invalid playback snapshot");
          }
        }
        if (step >= 4) return Response.json({ code: 1, msg: "模拟拒绝" });
        return Response.json({ code: 0, data: true });
      };
    }, Buffer.from(await book.xlsx.writeBuffer()).toString("base64"));
    await page.evaluate(() => (window as unknown as IpcWindow).ipcRenderer.invoke(
      "kuaishou-drama:collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null },
    ));
    const run = () => page.evaluate(() => (window as unknown as IpcWindow).ipcRenderer.invoke(
      "kuaishou-drama:collection:run", "demo",
    ));
    const result = await run();
    assert.equal(result.playCount, 9);
    assert.equal(result.dramaCount, 2);
    await assert.rejects(run(), /短剧列表已导入，播放量导入失败.*模拟拒绝/);
    await assert.rejects(run(), /短剧列表导入失败，播放量未提交.*模拟拒绝/);
  } finally {
    await app.close();
  }
});
