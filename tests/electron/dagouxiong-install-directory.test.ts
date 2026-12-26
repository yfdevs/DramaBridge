import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("studio checks the saved installation before asking for footage", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const { directory, launch } = await isolatedDesktop(t);
  const install = path.join(directory, "大狗熊 工作台");
  const exe = path.join(install, "app", "runtime", "electron.exe");
  await mkdir(path.dirname(exe), { recursive: true });
  await writeFile(exe, "");
  for (const restarted of [false, true]) {
    const app = await launch();
    try {
      const page = await app.firstWindow();
      page.setDefaultTimeout(8000);
      await app.evaluate(({ dialog }, selected) => {
        dialog.showOpenDialog = async (...args: unknown[]) => {
          const title = (args.at(-1) as { title: string }).title;
          if (title.includes("大狗熊安装目录")) return { canceled: false, filePaths: [selected] };
          console.log("studio-test-dialog", title);
          return { canceled: true, filePaths: [] };
        };
      }, install);
      await page.waitForURL("**/wechat-drama/service");
      assert.equal(await page.getByRole("button", { name: "测试生成工作台视频" }).count(), 0);
      await page.getByRole("link", { name: "大狗熊", exact: true }).click();
      const record = page.getByRole("button", { name: "选择剧目并开始" });
      const table = page.getByRole("table", { name: "录屏任务" });
      await table.getByRole("columnheader", { name: "总进度" }).waitFor();
      const read = () => page.evaluate(async () =>
        (await (window as unknown as IpcWindow).ipcRenderer.invoke("app:config:get")).config.dagouxiongInstallDir);
      await record.waitFor();
      assert.equal(await read(), restarted ? install : "");
      if (!restarted) {
        await record.click();
        await page.getByText(/请先在.*大狗熊工作台.*选择安装目录/).first().waitFor();
        await page.getByRole("button", { name: "全局配置" }).click();
        await page.locator('[aria-busy="false"] #dagouxiongInstallDir').waitFor();
        await page.getByRole("button", { name: "选择安装目录", exact: true }).click();
        await page.getByRole("button", { name: "保存", exact: true }).click();
        await page.getByRole("button", { name: "返回", exact: true }).waitFor();
        assert.equal(await read(), install);
      } else {
        await Promise.all([
          app.waitForEvent("console", { predicate: msg => msg.text().includes("studio-test-dialog"), timeout: 8000 }),
          record.click(),
        ]);
        // Remove the mock executable after the initial installation check.
        // Both selected jobs must fail locally without launching the studio.
        await app.evaluate(({ dialog }) => {
          dialog.showOpenDialog = async (...args: unknown[]) => {
            const options = args.at(-1) as { properties: string[] };
            if (!options.properties.includes("multiSelections")) throw new Error("请启用多选");
            await new Promise<void>(resolve => {
              Object.assign(dialog, { finishSelection: resolve });
              console.log("studio-picker-ready");
            });
            return { canceled: false, filePaths: ["剧目甲", "剧目乙"] };
          };
        });
        await Promise.all([
          app.waitForEvent("console", { predicate: msg => msg.text().includes("studio-picker-ready"), timeout: 8000 }),
          page.getByRole("button", { name: "添加本地目录", exact: true }).click(),
        ]);
        await unlink(exe);
        await app.evaluate(({ dialog }) => (dialog as typeof dialog & { finishSelection(): void }).finishSelection());
        await table.getByRole("button", { name: "重试任务" }).nth(1).waitFor();
        assert.equal(await table.getByRole("progressbar", { name: "任务总进度" }).count(), 2);
        await page.getByRole("searchbox", { name: "搜索任务" }).fill("剧目甲");
        assert.equal(await table.getByRole("progressbar").count(), 1);
        await table.getByRole("button", { name: "剧目甲" }).click();
        await page.getByRole("dialog").getByText(/未找到大狗熊启动程序/).waitFor();
        await page.keyboard.press("Escape");
        await page.reload();
        await table.getByRole("button", { name: "剧目乙" }).waitFor();
        const remove = table.getByRole("row").filter({ hasText: "剧目甲" }).getByRole("button", { name: "删除任务" });
        await remove.click();
        await page.getByRole("alertdialog").getByRole("button", { name: "取消" }).click();
        await remove.click();
        await page.getByRole("alertdialog").getByRole("button", { name: "确认删除" }).click();
        await remove.waitFor({ state: "detached" });
        assert.equal(await table.getByRole("button", { name: "剧目乙" }).count(), 1);
        await page.getByRole("button", { name: "添加本地目录", exact: true }).click();
        await page.getByText(/未找到大狗熊启动程序/).first().waitFor();
        await page.evaluate(() => { location.hash = "/wechat-drama/logs"; });
        await page.getByText(/剧创.*任务未完成.*未找到大狗熊启动程序/).first().waitFor();
      }
    } finally {
      await app.close();
    }
  }
  // Restart the whole desktop, not just the renderer. Only the undeleted
  // directory should come back, even though the studio isn't installed.
  for (const cleared of [false, true]) {
    const app = await launch();
    try {
      const page = await app.firstWindow();
      await page.waitForURL("**/wechat-drama/service");
      await page.getByRole("link", { name: "大狗熊", exact: true }).click();
      const jobs = () => page.evaluate(() =>
        (window as unknown as IpcWindow).ipcRenderer.invoke("wechat-drama:studio:list"));
      if (cleared) {
        assert.deepEqual(await jobs(), []);
      } else {
        await page.getByRole("button", { name: "剧目乙" }).waitFor();
        assert.deepEqual((await jobs()).map((job: { root: string }) => job.root), ["剧目乙"]);
        await page.getByRole("button", { name: "清空处理记录" }).click();
        await page.getByRole("button", { name: "选择剧目并开始" }).waitFor();
      }
    } finally {
      await app.close();
    }
  }
});
