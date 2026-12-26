import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("collection menus combine multi-select and account search and scope bulk selection to visible rows", {
  skip: !existsSync(desktopEntry), timeout: 30_000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(5000);
    await page.waitForSelector(".app-workspace");
    await page.evaluate(async () => {
      const { ipcRenderer } = window as unknown as IpcWindow;
      for (const [i, cron] of [null, "0 9 * * *", "0 9 * * 1"].entries()) {
        await ipcRenderer.invoke("qq-drama:collection-accounts:add", {
          accountId: String(100 + i), accountName: "剧场" + i, cron, playbackDays: 7,
        });
      }
      location.hash = "/qq-drama/collection";
    });
    const table = page.getByRole("table", { name: "采集账号列表" });
    await table.getByText("剧场2").waitFor();
    const rows = table.locator("tbody tr");
    const trigger = page.getByRole("button", { name: "筛选采集账号" });
    await trigger.click();
    await page.getByRole("menuitem", { name: "登录状态" }).hover();
    await page.getByRole("menuitemcheckbox", { name: /未登录/ }).waitFor();
    assert.equal(await page.getByRole("searchbox", { name: "搜索登录状态" }).count(), 0);
    await page.keyboard.press("Escape");
    await page.getByRole("searchbox", { name: "搜索筛选条件" }).fill("频率");
    await page.getByRole("menuitem", { name: "采集频率" }).hover();
    await page.getByRole("menuitemcheckbox", { name: /仅手动/ }).click();
    assert.equal(await rows.count(), 1);
    await page.getByRole("menuitemcheckbox", { name: /每天/ }).click();
    assert.equal(await rows.count(), 2);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await table.getByRole("checkbox", { name: "全选采集账号" }).click();
    await page.getByText("已选 2 个", { exact: true }).waitFor();
    await page.getByRole("searchbox", { name: "搜索采集账号" }).fill("101");
    assert.equal(await rows.count(), 1);
    assert.equal(await rows.getByRole("checkbox").isChecked(), false);
    await page.getByRole("button", { name: "清空搜索" }).click();
    await trigger.click();
    await page.getByRole("menuitem", { name: "恢复默认" }).click();
    assert.equal(await rows.count(), 3);
  } finally {
    await app.close();
  }
});
