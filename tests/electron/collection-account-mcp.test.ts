import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { startMcpServer } from "@dramabridge/mcp-server";
import { createCollectionAccountTools } from "../../electron/platforms/shared/collection-account-mcp";
import { createPddTools } from "../../electron/platforms/pinduoduo-drama/mcp";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("LAN and loopback expose identical account and repair tools", async t => {
  const server = await startMcpServer([
    createCollectionAccountTools(new Map()),
    createPddTools(async () => ({})),
  ], 0);
  t.after(() => server.close());
  const lists = await Promise.all(server.urls().map(async url => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    return (await response.json()).result.tools;
  }));
  for (const tools of lists) {
    assert.deepEqual(tools, lists[0]);
    assert.ok(tools.some(({ name }: { name: string }) => name === "collection_account_add"));
    assert.ok(tools.some(({ name }: { name: string }) => name === "pdd_retry_failed_upload"));
  }
  t.diagnostic(`Verified ${lists.length} network addresses`);
});

test("MCP and the desktop share collection accounts across all platforms", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const { urls, error } = await page.evaluate(() =>
      (window as unknown as IpcWindow).ipcRenderer.invoke("app:mcp:status"));
    assert.ok(urls[0], error);
    async function rpc(method: string, params: object = {}) {
      const response = await fetch(urls[0], {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const body = await response.json();
      assert.ok(body.result, JSON.stringify(body.error));
      return body.result;
    }
    const call = (action: string, args: object) =>
      rpc("tools/call", { name: "collection_account_" + action, arguments: args });
    const { tools } = await rpc("tools/list");
    t.diagnostic(`Desktop MCP exposes ${tools.length} tools`);
    const accounts = tools.filter((item: { name: string }) => item.name.startsWith("collection_account_"));
    assert.equal(accounts.length, 6);
    const names = tools.map((tool: { name: string }) => tool.name);
    assert.ok(names.includes("collection_account_add"));
    assert.ok(names.includes("pdd_retry_failed_upload"));
    assert.ok(tools[names.indexOf("pdd_get_drama")].inputSchema.properties.includeBindings);
    const { platforms } = (await rpc("tools/call", { name: "list_platforms", arguments: {} })).structuredContent;
    const ids = platforms.map(({ id }: { id: string }) => id);
    assert.deepEqual(accounts[0].inputSchema.properties.platform.enum.sort(), ids.sort());
    for (const platform of ids) {
      const target = { platform, accountId: "001" };
      const added = await call("add", { ...target, accountName: "测试账号" });
      assert.equal(added.structuredContent?.account.cron, null, platform);
      const edited = await call("update", { ...target, schedule: "每周" });
      assert.equal(edited.structuredContent?.account.cron, "0 9 * * 1", platform);
      assert.equal((await call("status", target)).structuredContent?.statuses[0].accountId, "001", platform);
      assert.equal((await call("delete", target)).structuredContent?.deleted, true, platform);
    }
    await page.getByRole("tab", { name: "采集", exact: true }).click();
    const row = page.getByRole("row").filter({ hasText: "00123-A" });
    const key = { platform: "wechat-drama", accountId: "00123-A" };
    const midnight = { platform: "douyin-drama", accountId: "midnight" };
    const created = await call("add", { ...midnight, accountName: "零点测试", cron: "0  0 * * *", playbackDays: 7 });
    assert.equal(created.structuredContent.account.cron, "0 0 * * *");
    for (const cron of ["", "0 0 * * * *", "0 24 * * *", "*/0 * * * *", "0 0 31 2 *"]) {
      assert.equal((await call("update", { ...midnight, cron })).isError, true);
    }
    assert.equal((await call("update", { ...midnight, schedule: "每天", cron: "0 0 * * *" })).isError, true);
    const renamed = (await call("update", { ...midnight, accountName: "改名" })).structuredContent.account;
    assert.equal(renamed.cron, "0 0 * * *");
    assert.equal(renamed.customCron, true);
    assert.equal(renamed.playbackDays, 7);
    await call("update", { ...midnight, schedule: "每 3 天" });
    const changed = (await call("update", { ...midnight, cron: "0 0 * * *" })).structuredContent.account;
    assert.equal(changed.cron, "0 0 * * *");
    assert.equal(changed.anchorDate, undefined);
    assert.equal(changed.intervalDays, undefined);
    assert.equal((await call("update", { ...midnight, cron: null })).structuredContent.account.cron, null);
    await call("delete", midnight);
    const input = { ...key, accountName: "样本", schedule: "每 3 天" };
    const added = (await call("add", input)).structuredContent.account;
    await row.waitFor();
    assert.ok(added.anchorDate);
    assert.equal((await call("add", input)).isError, true);
    assert.equal((await call("update", { ...key, playbackDays: 7 })).isError, true);
    const updated = (await call("update", { ...key, accountName: "新名称" })).structuredContent.account;
    assert.deepEqual(updated, { ...added, accountName: "新名称" });
    await row.getByText("新名称").waitFor();
    await call("add", { ...input, platform: "douyin-drama", playbackDays: 7 });
    await call("add", { ...input, accountId: "002" });
    assert.equal((await call("status", { platform: key.platform })).structuredContent.statuses.length, 2);
    assert.deepEqual((await call("status", key)).structuredContent.statuses,
      [{ accountId: key.accountId, state: "not-logged-in", active: false }]);
    assert.equal((await call("delete", key)).structuredContent.deleted, true);
    await row.waitFor({ state: "detached" });
    assert.equal((await call("login", key)).isError, true);
    const remaining = (await call("list", {})).structuredContent.accounts;
    assert.equal(remaining.length, 2);
    assert.equal(remaining.find((item: typeof key) => item.accountId === key.accountId).platform, "douyin-drama");
  } finally {
    await app.close();
  }
});
