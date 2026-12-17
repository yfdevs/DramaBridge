import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("Baidu startup defaults to on and follows the saved switch across app restarts", {
  skip: !existsSync(desktopEntry), timeout: 90_000,
}, async t => {
  const { directory, launch } = await isolatedDesktop(t, { checkBaiduStartup: true });
  for (const [index, enabled] of [true, false, true].entries()) {
    const app = await launch();
    try {
      const page = await app.firstWindow();
      page.setDefaultTimeout(12_000);
      await page.getByRole("button", { name: "全局配置" }).click();
      const readSetting = () => page.evaluate(async () => {
        const api = (window as unknown as IpcWindow).ipcRenderer;
        return (await api.invoke("app:config:get")).config.baiduNetdiskAutoConnectOnStartup;
      });
      assert.equal(await readSetting(), enabled);
      const toggle = page.getByRole("main", { name: "全局配置" })
        .locator('[aria-busy="false"]').getByRole("switch", { name: "自动启动百度网盘" });
      assert.equal(await toggle.isChecked(), enabled);
      if (index < 2) {
        await toggle.click();
        await page.getByRole("button", { name: "保存", exact: true }).click();
        await page.getByRole("button", { name: "返回", exact: true }).waitFor();
        assert.equal(await readSetting(), !enabled);
        if (index === 0) {
          // Saving a different preference must not turn startup back on.
          await page.evaluate(async () => {
            const api = (window as unknown as IpcWindow).ipcRenderer;
            await api.invoke("app:config:save", { baiduNetdiskDownloadTimeoutMinutes: "90" });
          });
        }
      }
    } finally {
      await app.close();
    }
  }
  // The title bar polls status in either mode. Check the main process startup branch.
  const logs = path.join(directory, "logs");
  const files = (await readdir(logs)).filter(name => name.startsWith("app-")).sort();
  const log = (await Promise.all(files.map(name => readFile(path.join(logs, name), "utf8")))).join("\n");
  const started = "Checking Baidu Netdisk connection";
  const skipped = "Baidu Netdisk startup connection disabled by global configuration";
  assert.deepEqual(log.match(new RegExp(`${started}|${skipped}`, "g")), [started, skipped, started]);
});
