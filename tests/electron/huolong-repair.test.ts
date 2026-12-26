import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("Huolong repair uses collection accounts and replaces only complete snapshots", {
  skip: !existsSync(desktopEntry), timeout: 45000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(5000);
    page.on("pageerror", error => t.diagnostic(error.message));
    await page.waitForSelector(".app-workspace");
    await app.evaluate(() => {
      const { chromium } = globalThis.require("playwright");
      let attempt = 0;
      chromium.launch = async (options: { channel?: string; headless?: boolean }) => {
        if (options.channel !== "chromium" || !options.headless) throw Error("expected bundled headless Chromium");
        return {
          async close() {},
          async newPage({ storageState }: { storageState: string }) {
            if (!storageState.endsWith("storage-state.json")) throw Error("missing credentials");
            return {
              async goto() {},
              async waitForRequest() { return { url() { return "https://access.v.qq.com/GetList"; } }; },
              context() { return { request: {
                async fetch(address: string, options: { data?: { cid: string } }) {
                  const url = new URL(address);
                  const list = url.pathname === "/GetList";
                  if (list) {
                    if (url.searchParams.get("shelf_status") !== "1" || url.searchParams.get("cover_verify_status") !== "102") throw Error("wrong filters");
                    attempt++;
                  } else if (!url.pathname.endsWith("/GetCoverDetailInfo") || options.data?.cid !== "abc") throw Error("unexpected request");
                  const data = list ? {
                    pagination: { page: 1, page_size: 10, total: 1 },
                    list: [{ cid: "abc", title: "示例剧", video_num: 8, publish_date_desc: "2026-12-22",
                      shelf_status: { status: 1, desc: "待上架" }, verify_status: { status: 102, desc: "未通过" } }],
                  } : { info: { cid: attempt === 3 ? "wrong" : "abc", error_reason: { user_title: "标题有误" + attempt } } };
                  return { ok() { return true; }, async json() { return { ret: 0, data }; }, async dispose() {} };
                },
              } }; },
            };
          },
        };
      };
    });
    await page.evaluate(async () => {
      await (window as unknown as IpcWindow).ipcRenderer.invoke("tencent-huolong-drama:collection-accounts:add",
        { accountId: "demo", accountName: "剧场", cron: null });
      location.hash = "/tencent-huolong-drama/repair";
    });
    const start = page.getByRole("toolbar", { name: "改剧操作" }).getByRole("button", { name: "启动", exact: true });
    for (const version of [1, 2]) {
      await start.click();
      await page.getByText("【专辑标题】标题有误" + version, { exact: true }).waitFor();
      assert.equal(await page.getByText("示例剧", { exact: true }).count(), 1);
    }
    await page.screenshot({path: ".cache/huolong-repair-ui.png"});
    await page.getByRole("button", { name: "详情", exact: true }).click();
    await page.getByRole("dialog").getByText("示例剧").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "全部列" }).click();
    await page.getByRole("columnheader", { name: "审核码" }).waitFor();
    const search = page.getByRole("searchbox", { name: "搜索改剧任务" });
    await search.fill("其他剧名");
    await page.getByText("没有匹配的任务").waitFor();
    await page.getByRole("button", { name: "清空筛选" }).click();
    await start.click();
    await page.getByText(/CID 不匹配/).waitFor();
    const tasks = await page.evaluate(async () =>
      (await (window as unknown as IpcWindow).ipcRenderer.invoke("tencent-huolong-drama:repair:list", "demo")).tasks);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].error_reason.user_title, "标题有误2");
    await page.getByRole("toolbar", { name: "改剧操作" }).getByRole("button", { name: "添加账号" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByPlaceholder("账号 ID").fill("demo2");
    await dialog.getByPlaceholder("账号名称").fill("另一个剧场");
    await dialog.getByRole("button", { name: "添加账号" }).click();
    await page.getByText("还没有改剧任务").waitFor();
    const ids = await page.evaluate(async () =>
      (await (window as unknown as IpcWindow).ipcRenderer.invoke("tencent-huolong-drama:collection-accounts:list"))
        .map((item: { accountId: string }) => item.accountId));
    assert.deepEqual(ids.sort(), ["demo", "demo2"]);
  } catch (error) {
    t.diagnostic((await (await app.firstWindow()).locator("body").innerText()).slice(-500));
    throw error;
  } finally {
    await app.close();
  }
});
