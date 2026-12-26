import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("Douyin IPC imports a shared drama list and distinct Douyin and Hongguo measures", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const { launch, directory } = await isolatedDesktop(t);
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
      new Store({ name: "douyin-drama-config" }).set("config.apiBaseUrl", "http://127.0.0.1:1");
      const { request } = globalThis.require("playwright");
      request.newContext = async () => ({
        async dispose() {},
        async fetch(url: string, { data }: { data?: { playlet_source?: number } }) {
          const result = !data
            ? { total: 1, list: [{ id: "123", content: {
              book_name: "示例", final_chapter_number: 8, verify_status: 2, on_shelf_audit_status: 3,
              douyin_publish_status: 2, fanqie_publish_status: 3,
            } }] }
            : url.includes("/selected_playlet/")
              ? { playlet_brief_infos: [{ playlet_id: "123" }] }
              : url.includes("/metric/overview/")
                ? { metrics: [
                  { meta: { key: "date" }, data: { value: "20250107" } },
                  { meta: { key: "server_vv" }, data: { value: data.playlet_source ? "23" : "8" } },
                ] }
                : { total: 1, playlet_ranks: [{ playlet_id: "123", playlet_name: "示例", series_id: "888",
                  metrics: [
                    { meta: { key: "server_vv" }, data: { value: "8" } },
                    { meta: { key: "server_vv_all" }, data: { value: "760" } },
                  ] }] };
          return { ok() { return true; }, async dispose() {}, async json() { return { code: 0, data: result }; } };
        },
      });
      let batch = "", stage = 0, attempt = 0;
      globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/b/auth/login") return Response.json({ message: "OK", data: { tokenName: "Authorization", tokenValue: "test" } });
        const body = JSON.parse(String(init?.body));
        if (new Headers(init?.headers).get("Authorization") !== "test") throw new Error("invalid auth");
        if (body.accountId === "failed") return Response.json({ code: 400, message: "测试失败" });
        if (body.accountId !== "demo") throw new Error("unexpected account");
        if (path === "/api/b/douyin/collection/dramas") {
          stage = 0;
          attempt++;
          if (!body.batchId || body.batchId === batch) throw new Error("invalid batch");
          const row = body.dramas[0];
          if (!row.douyinOnline || row.hongguoOnline !== false) throw new Error("invalid status");
          batch = body.batchId;
        } else if (path === "/api/b/douyin/collection/playbacks" && body.batchId === batch
            && body.endDate === "2025-01-07" && body.startDate === "2025-01-01" && body.playbacks[0].seriesId === "123") {
          if (stage === 1 && (body.source !== "douyin" || body.metric !== "server_vv_all"
            || !body.collectedAt || body.playbacks[0].playCount !== 760 || body.playbacks[0].periodPlayCount !== 8)) {
            throw new Error("invalid cumulative value");
          }
          if (stage === 2 && (body.source !== "hongguo" || body.metric !== "server_vv" || body.playbacks[0].playCount !== 23)) {
            throw new Error("invalid weekly report");
          }
        } else throw new Error("unexpected import");
        stage++;
        const state = globalThis as typeof globalThis & { douyinImports?: string[] };
        (state.douyinImports ??= []).push(body.source ?? "dramas");
        if (attempt === 2 && body.source === "douyin") return Response.json({ code: 400, message: "测试失败" });
        return Response.json({ code: 0, data: true });
      };
    });
    const result = await page.evaluate(async () => {
      const { ipcRenderer } = window as unknown as IpcWindow;
      await ipcRenderer.invoke("douyin-drama:collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null });
      return ipcRenderer.invoke("douyin-drama:collection:run", "demo");
    });
    assert.equal(result.dramaCount, 1);
    assert.equal(result.douyinCount, 1);
    assert.equal(result.hongguoCount, 1);
    const history = () => page.evaluate(() => (window as unknown as IpcWindow).ipcRenderer.invoke(
      "douyin-drama:collection-accounts:results",
    ));
    const [success] = await history();
    assert.equal(success.outcome, "success");
    assert.ok(success.lastSuccessAt > 0);
    await assert.rejects(page.evaluate(() => (window as unknown as IpcWindow).ipcRenderer.invoke(
      "douyin-drama:collection:run", "demo",
    )), /抖音播放量导入失败/);
    const [failed] = await history();
    assert.equal(failed.outcome, "failed");
    assert.equal(failed.lastSuccessAt, success.lastSuccessAt);
    assert.match(failed.message, /抖音播放量导入失败/);
    const imports = await app.evaluate(() => (globalThis as typeof globalThis & { douyinImports?: string[] }).douyinImports);
    assert.deepEqual(imports, ["dramas", "douyin", "hongguo", "dramas", "douyin", "hongguo"]);

    const records = await readdir(path.join(directory, "collection-requests"));
    assert.equal(records.filter(name => name.endsWith(".json")).length, 6);
    assert.equal(records.filter(name => name.endsWith(".curl.txt")).length, 6);
    const accounts = (action: string, input?: unknown) => page.evaluate(
      ({ action, input }) => (window as unknown as IpcWindow).ipcRenderer.invoke(
        "douyin-drama:collection-accounts:" + action, input,
      ), { action, input },
    );
    await accounts("add", { accountId: "failed", accountName: "失败账号" });
    await accounts("add", { accountId: "keep", accountName: "保留账号" });
    await assert.rejects(accounts("delete-many", ["demo", "missing"]), /没有这个采集账号/);
    assert.equal((await accounts("list")).length, 3);
    await page.locator('.app-sidebar-content a[href="#/douyin-drama/service"]').click();
    await page.getByRole("tab", { name: "采集", exact: true }).click();
    const all = page.getByRole("checkbox", { name: "全选采集账号" });
    const keep = page.getByRole("checkbox", { name: /选择账号 保留账号/ });
    await all.click();
    await keep.click();
    assert.equal(await all.getAttribute("aria-checked"), "mixed");
    await page.getByRole("button", { name: "批量手动采集" }).click();
    await page.getByText("已选 1 个", { exact: true }).waitFor();
    assert.ok(await page.getByRole("checkbox", { name: /选择账号 失败账号/ }).isChecked());
    assert.equal(await app.evaluate(() => (globalThis as typeof globalThis & { douyinImports?: string[] }).douyinImports?.length), 9);
    await page.getByRole("checkbox", { name: /选择账号 示例/ }).click();
    const remove = page.getByRole("button", { name: "批量删除" });
    await remove.click();
    const dialog = page.getByRole("alertdialog");
    assert.doesNotMatch(await dialog.innerText(), /保留账号/);
    await dialog.getByRole("button", { name: "取消" }).click();
    assert.equal((await accounts("list")).length, 3);
    await remove.click();
    await dialog.getByRole("button", { name: "确认删除" }).click();
    await remove.waitFor({ state: "detached" });
    assert.ok(await keep.isVisible());
    assert.equal(await keep.isChecked(), false);
    assert.deepEqual((await accounts("list")).map((item: { accountId: string }) => item.accountId), ["keep"]);
    assert.deepEqual(await history(), []);
  } finally {
    await app.close();
  }
});
