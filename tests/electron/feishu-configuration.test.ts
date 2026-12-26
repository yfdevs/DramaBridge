import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("Feishu is optional and saves independently of global settings", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const { directory, launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(8000);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("全局配置").click();
    await button("配置飞书连接").waitFor();
    assert.equal(existsSync(path.join(directory, "feishu-tables.json")), false);
    const toggle = page.getByRole("switch", { name: "自动启动百度网盘" });
    await toggle.click();
    await button("保存").click();
    await button("返回").waitFor();
    assert.equal(existsSync(path.join(directory, "feishu-tables.json")), false);
    await button("配置飞书连接").click();
    const dialog = page.getByRole("dialog", { name: "飞书表格连接" });
    const secret = dialog.getByLabel("App Secret");
    await dialog.getByLabel("App ID").fill("cli_test123");
    await secret.fill("example-only");
    assert.equal(await dialog.getByLabel("任务表链接").count(), 0);
    await dialog.getByLabel("App ID").fill("invalid");
    await button("保存飞书连接").click();
    await dialog.getByRole("alert").waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await toggle.click();
    await button("保存").click();
    await button("返回").waitFor();
    assert.equal(await page.evaluate(async () => {
      const api = (window as unknown as IpcWindow).ipcRenderer;
      return (await api.invoke("app:config:get")).config.baiduNetdiskAutoConnectOnStartup;
    }), false);
    await button("配置飞书连接").click();
    await secret.waitFor();
    assert.equal(await secret.inputValue(), "");
    await dialog.getByLabel("App ID").fill("cli_test123");
    await secret.fill("example-only");
    await button("保存飞书连接").click();
    await dialog.getByText("飞书连接已保存，可测试连接").waitFor();
    assert.equal(await secret.inputValue(), "");
    assert.equal(await button("测试连接").isEnabled(), true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await button("配置飞书连接").click();
    await secret.waitFor();
    assert.equal(await dialog.getByLabel("App ID").inputValue(), "cli_test123");
    assert.equal(await secret.inputValue(), "");
    assert.equal(await dialog.getByLabel("任务表链接").count(), 0);
  } finally {
    await app.close();
  }
});
