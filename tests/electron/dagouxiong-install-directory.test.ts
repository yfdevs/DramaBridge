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
      const record = page.getByRole("button", { name: /选择剧目并开始|重新选择剧目/ });
      await page.getByRole("progressbar", { name: "任务总进度" }).waitFor();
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
        await unlink(exe);
        await record.click();
        await page.getByText(/未找到大狗熊启动程序/).first().waitFor();
        await page.evaluate(() => { location.hash = "/wechat-drama/logs"; });
        await page.getByText(/剧创.*任务未完成.*未找到大狗熊启动程序/).first().waitFor();
      }
    } finally {
      await app.close();
    }
  }
});
