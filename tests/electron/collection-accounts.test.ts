import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { formatISO } from "date-fns";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

const schedules = [
  { label: "仅手动", detail: "仅手动", cron: null },
  { label: "每天", detail: "每天 09:00", cron: "0 9 * * *" },
  { label: "每 3 天", detail: "每 3 天 09:00", cron: "0 9 * * *" },
  { label: "每周", detail: "每周一 09:00", cron: "0 9 * * 1" },
  { label: "每月", detail: "每月 1 日 09:00", cron: "0 9 1 * *" },
];

test("edit locks the ID and preserves the schedule anchor, delete is confirmed and scoped to this platform", {
  skip: !existsSync(desktopEntry), timeout: 90_000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  let app = await launch();
  try {
    let page = await app.firstWindow();
    page.setDefaultTimeout(6_000);
    await page.waitForSelector(".app-workspace");
    const invoke = (action: string, ...args: unknown[]) => page.evaluate(
      ({ action, args }) => (window as unknown as IpcWindow).ipcRenderer.invoke(
        "wechat-drama:collection-accounts:" + action, ...args,
      ), { action, args },
    );
    const id = "00123-A";
    const original = {
      accountId: id, accountName: "原来的名称", cron: "0 9 * * *", intervalDays: 3, anchorDate: "2025-02-27",
    };
    const legacy = { accountId: "002", accountName: "旧版账号", cron: "*/15 * * * *" };
    await app.evaluate((_, accounts) => {
      const { default: Store } = globalThis.require("electron-store") as typeof import("electron-store");
      new Store({ name: "wechat-drama-collection-accounts" }).set("accounts", accounts);
    }, [original, legacy]);
    await page.evaluate(account => (window as unknown as IpcWindow).ipcRenderer.invoke(
      "douyin-drama:collection-accounts:add", account,
    ), { accountId: id, accountName: "另一个平台" });
    const settings = { accountName: "编辑后", cron: "0 9 * * 1" };
    await assert.rejects(invoke("update", id, { ...settings, accountId: "改掉 ID" }), /账号 ID 不允许修改/);
    await assert.rejects(invoke("update", id, { ...settings, accountName: "  " }), /请填写账号名称/);
    await assert.rejects(invoke("update", id, { ...settings, cron: legacy.cron }), /采集频率/);
    await assert.rejects(invoke("update", id, { ...settings, intervalDays: 3 }), /采集频率/);
    await assert.rejects(invoke("update", id, { ...settings, playbackDays: 1 }), /不支持/);
    await assert.rejects(invoke("update", "missing", settings), /没有这个采集账号/);
    await assert.rejects(invoke("delete", "missing"), /没有这个采集账号/);
    assert.deepEqual(await invoke("list"), [original, legacy]);

    await page.getByRole("tab", { name: "采集", exact: true }).click();
    const table = page.getByRole("table", { name: "采集账号列表" });
    const row = table.getByRole("row").filter({ hasText: id });
    const edit = row.getByRole("button", { name: "编辑", exact: true });
    const dialog = page.getByRole("dialog", { name: "编辑采集账号" });
    const save = dialog.getByRole("button", { name: "保存" });
    const name = dialog.getByLabel("账号名称");
    await row.getByText("未登录", { exact: true }).hover();
    await page.locator('[data-slot="tooltip-content"]').filter({ hasText: "完成登录" }).waitFor();
    await edit.click();
    assert.equal(await dialog.getByLabel("账号 ID").inputValue(), id);
    assert.equal(await dialog.getByLabel("账号 ID").isEditable(), false);
    assert.equal(await name.inputValue(), original.accountName);
    await dialog.locator("#collection-account-name:focus").waitFor();
    assert.ok(await dialog.getByRole("radio", { name: "每 3 天" }).isChecked());
    await dialog.getByText(original.anchorDate, { exact: false }).waitFor();
    await name.fill("   ");
    assert.ok(await save.isDisabled());
    await name.fill("放弃修改");
    await dialog.getByRole("radio", { name: "每月" }).click();
    await dialog.getByRole("button", { name: "取消" }).click();
    await edit.click();
    assert.equal(await name.inputValue(), original.accountName);
    assert.ok(await dialog.getByRole("radio", { name: "每 3 天" }).isChecked());
    await name.fill("  编辑后  ");
    await save.click();
    await row.getByText("编辑后", { exact: true }).waitFor();
    assert.deepEqual(await invoke("list"), [{ ...original, accountName: "编辑后" }, legacy]);
    for (const index of [3, 4, 1, 2, 0]) {
      const schedule = schedules[index]!;
      await edit.click();
      await dialog.getByRole("radio", { name: schedule.label, exact: true }).click();
      await save.click();
      await dialog.waitFor({ state: "hidden" });
      await row.getByRole("cell", { name: schedule.detail, exact: true }).waitFor();
      assert.deepEqual(await invoke("list"), [{
        accountId: id, accountName: "编辑后", cron: schedule.cron,
        ...(index === 2 ? { intervalDays: 3, anchorDate: formatISO(new Date(), { representation: "date" }) } : {}),
      }, legacy]);
    }
    await edit.click();
    await dialog.getByRole("radio", { name: "自定义" }).click();
    const expression = dialog.getByLabel("Cron 表达式");
    assert.equal(await expression.inputValue(), "0 0 * * *");
    await expression.fill("0 25 * * *");
    await save.click();
    await dialog.getByRole("alert").waitFor();
    await expression.fill("0 0 * * *");
    await save.click();
    await row.getByText("每天 00:00").waitFor();
    await edit.click();
    assert.equal(await expression.inputValue(), "0 0 * * *");
    await dialog.getByRole("button", { name: "取消" }).click();
    const other = table.getByRole("row").filter({ hasText: legacy.accountId });
    await other.getByRole("button", { name: "编辑" }).click();
    assert.ok(await dialog.getByRole("radio", { name: "原频率" }).isChecked());
    await name.fill("旧版改名");
    await save.click();
    await other.getByText("旧版改名").waitFor();
    assert.deepEqual((await invoke("list"))[1], { ...legacy, accountName: "旧版改名" });
    const remove = row.getByRole("button", { name: "删除", exact: true });
    const confirm = page.getByRole("alertdialog", { name: "删除采集账号？" });
    await remove.click();
    assert.match(await confirm.innerText(), /编辑后.*00123-A.*登录状态会保留/s);
    await confirm.getByRole("button", { name: "取消" }).click();
    assert.equal((await invoke("list")).length, 2);
    await remove.click();
    await confirm.getByRole("button", { name: "确认删除" }).click();
    await row.waitFor({ state: "detached" });
    assert.equal(await table.getByRole("row").count(), 2);
    await assert.rejects(invoke("login", id), /没有这个采集账号/);
    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    assert.deepEqual(await invoke("list"), [{ ...legacy, accountName: "旧版改名" }]);
    assert.deepEqual(await page.evaluate(() => (window as unknown as IpcWindow).ipcRenderer.invoke(
      "douyin-drama:collection-accounts:list",
    )), [{ accountId: id, accountName: "另一个平台", cron: null }]);
  } finally {
    await app.close();
  }
});

test("collection follows service, isolates accounts, validates schedules and offers login, edit and delete", {
  skip: !existsSync(desktopEntry), timeout: 120_000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  let app = await launch();
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(8_000);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const links = page.locator('.app-sidebar-content a[href^="#/"][href$="-drama/service"]');
    await links.first().waitFor();
    const periodPlatforms = ["kuaishou-drama", "qq-drama", "taobao-drama", "douyin-drama"];
    const ids = await links.evaluateAll(nodes => nodes.map(node => node.getAttribute("href")!.split("/")[1]));
    assert.equal(ids.length, 14);
    assert.equal(new Set(ids).size, ids.length);
    const dialog = page.getByRole("dialog", { name: "添加采集账号" });
    const add = page.getByRole("toolbar", { name: "采集账号操作" }).getByRole("button", { name: "添加" });
    const save = dialog.getByRole("button", { name: "保存" });
    const table = page.getByRole("table", { name: "采集账号列表" });
    const accountId = "00123-A";
    const anchorDates = new Map<string, string>();
    for (const [i, platform] of ids.entries()) {
      await links.nth(i).click();
      const tab = page.getByRole("tab", { name: "采集", exact: true });
      await tab.and(page.locator(`[href="#/${platform}/collection"]`)).click();
      const routes = await page.getByRole("tab").evaluateAll(nodes => nodes.map(node => node.getAttribute("href")));
      const service = routes.indexOf(`#/${platform}/service`);
      assert.ok(service >= 0);
      const hasRepair = ["pinduoduo-drama", "tencent-huolong-drama"].includes(platform);
      assert.equal(routes[service + (hasRepair ? 2 : 1)], `#/${platform}/collection`);
      await table.getByText("暂无采集账号").waitFor();
      await table.getByRole("columnheader", { name: "采集状态" }).waitFor();
      await table.getByRole("columnheader", { name: "上次采集" }).waitFor();
      await add.click();
      const hint = await dialog.locator("#collection-account-id-hint").innerText();
      assert.match(hint, /共用/);
      if (platform === "tiktok-drama") assert.match(hint, /default/);
      if (platform === "pinduoduo-drama") assert.match(hint, /手机号/);
      assert.ok(await dialog.getByRole("radio", { name: "仅手动" }).isChecked());
      assert.equal(await dialog.getByRole("radiogroup", { name: "采集频率" }).getByRole("radio").count(), schedules.length + 1);
      const period = dialog.getByRole("radiogroup", { name: "播放量统计周期" });
      assert.equal(await period.count(), Number(periodPlatforms.includes(platform)));
      if (periodPlatforms.includes(platform)) {
        assert.ok(await period.getByRole("radio", { name: "近 7 天" }).isChecked());
        await period.getByRole("radio", { name: "昨天" }).click();
      }
      const schedule = schedules[i % schedules.length];
      await dialog.getByRole("radio", { name: schedule.label, exact: true }).click();
      if (schedule.cron) assert.equal(await dialog.locator("code").textContent(), schedule.cron);
      await dialog.getByLabel("账号 ID").fill("  " + accountId + " ");
      assert.ok(await save.isDisabled());
      await dialog.getByLabel("账号名称").fill(` 测试账号 ${i} `);
      if (schedule.label === "每 3 天") anchorDates.set(platform, formatISO(new Date(), { representation: "date" }));
      await save.click();
      await dialog.waitFor({ state: "hidden" });
      const row = table.getByRole("row").filter({ hasText: accountId });
      assert.deepEqual((await row.getByRole("cell").allTextContents()).slice(0, 3),
        [accountId, `测试账号 ${i}`, schedule.detail]);
      if (periodPlatforms.includes(platform)) {
        assert.equal(await row.getByRole("cell").nth(3).innerText(), "昨天");
        await assert.rejects(page.evaluate(id => (window as unknown as IpcWindow).ipcRenderer.invoke(
          id + ":collection-accounts:add", { accountId: "bad", accountName: "非法周期", playbackDays: 3 },
        ), platform), /统计周期/);
      }
      if (i < schedules.length && schedule.cron) {
        await row.getByText(schedule.detail).hover();
        const tooltip = page.locator('[data-slot="tooltip-content"]').filter({ hasText: schedule.cron });
        await tooltip.waitFor();
        if (anchorDates.has(platform)) assert.ok((await tooltip.innerText()).includes(anchorDates.get(platform)!));
      }
      const manual = row.getByRole("button", { name: "手动采集", exact: true });
      const supported = ["kuaishou-drama", "iqiyi-drama", "baidu-drama", "taobao-drama", "pinduoduo-drama", "tencent-huolong-drama", "weibo-drama", "qq-drama", "douyin-drama"].includes(platform);
      assert.equal(await manual.isEnabled(), supported);
      await row.getByText(supported ? "待采集" : "暂未开放", { exact: true }).waitFor();
      await row.getByText("—", { exact: true }).waitFor();
      if (supported) {
        await assert.rejects(page.evaluate(id => (window as unknown as IpcWindow).ipcRenderer.invoke(
          id + ":collection:run", "未添加的账号",
        ), platform), /采集账号无效/);
      }
      assert.ok(await row.getByRole("button", { name: "登录", exact: true }).isEnabled());
      await row.getByText("未登录", { exact: true }).waitFor();
      assert.ok(await row.getByRole("button", { name: "编辑", exact: true }).isEnabled());
      assert.ok(await row.getByRole("button", { name: "删除", exact: true }).isEnabled());
      const buttonsFit = await row.getByRole("cell").last().evaluate(cell => cell.scrollWidth <= cell.clientWidth);
      assert.ok(buttonsFit, platform + " action buttons fit without clipping");
      if (!supported) {
        await manual.locator("..").hover();
        await page.locator('[data-slot="tooltip-content"]').filter({ hasText: "手动采集暂未开放" }).waitFor();
      }
      if (i === 0) {
        await add.click();
        await dialog.getByLabel("账号 ID").fill(accountId);
        await dialog.getByLabel("账号名称").fill("重复账号");
        await save.click();
        await dialog.getByRole("alert").filter({ hasText: "已在当前平台" }).waitFor();
        await dialog.getByRole("button", { name: "取消" }).click();
        assert.equal(await table.getByRole("row").count(), 2);
        for (const invalid of [
          { cron: "99 99 * * *" }, { cron: "*/15 * * * *" }, { cron: "0 9 */3 * *" },
          { cron: "0 9 * * 1", intervalDays: 3 }, { cron: "0 9 * * *", intervalDays: 2 },
        ]) {
          await assert.rejects(page.evaluate(({ id, invalid }) => (window as unknown as IpcWindow).ipcRenderer.invoke(
            `${id}:collection-accounts:add`, { accountId: "bad", accountName: "非法配置", ...invalid },
          ), { id: platform, invalid }), /采集频率/);
        }
        await assert.rejects(page.evaluate(id => (window as unknown as IpcWindow).ipcRenderer.invoke(
          `${id}:collection-accounts:add`, { accountId: "   ", accountName: "无效账号" },
        ), platform), /请填写账号/);
        await assert.rejects(page.evaluate(id => (window as unknown as IpcWindow).ipcRenderer.invoke(
          `${id}:collection-accounts:add`, { accountId: "..", accountName: "无效账号" },
        ), platform), /账号 ID 无效/);
        if (process.platform === "win32") {
          await assert.rejects(page.evaluate(id => (window as unknown as IpcWindow).ipcRenderer.invoke(
            `${id}:collection-accounts:add`, { accountId: "00123-a", accountName: "同一目录" },
          ), platform), /已在当前平台/);
        }
        await assert.rejects(page.evaluate(id => (window as unknown as IpcWindow).ipcRenderer.invoke(
          `${id}:collection-accounts:login`, "未添加的账号",
        ), platform), /没有这个采集账号/);
        await page.evaluate(id => (window as unknown as IpcWindow).ipcRenderer.invoke(
          `${id}:collection-accounts:add`, { accountId: "002", accountName: "备用账号" },
        ), platform);
      }
    }
    assert.deepEqual(errors, []);
    await app.close();
    app = await launch();
    const restored = await app.firstWindow();
    await restored.waitForSelector(".app-workspace");
    for (const [i, id] of ids.entries()) {
      const accounts = await restored.evaluate(platform => (window as unknown as IpcWindow).ipcRenderer.invoke(
        `${platform}:collection-accounts:list`,
      ), id);
      const expected = [{
        accountId, accountName: `测试账号 ${i}`, cron: schedules[i % schedules.length].cron,
        ...(periodPlatforms.includes(id) ? { playbackDays: 1 } : {}),
        ...(anchorDates.has(id) ? { intervalDays: 3, anchorDate: anchorDates.get(id) } : {}),
      }];
      if (i === 0) expected.unshift({ accountId: "002", accountName: "备用账号", cron: null });
      assert.deepEqual(accounts, expected);
    }
  } finally {
    await app.close();
  }
});
