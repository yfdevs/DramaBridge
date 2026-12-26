import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { BrowserContext, ElectronApplication } from "playwright";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

const hosts = {
  "wechat-drama": "channels.weixin.qq.com",
  "wechat-miniprogram-drama": "mp.weixin.qq.com",
  "meituan-drama": "czz.meituan.com",
  "taobao-drama": "creator.guanghe.taobao.com",
  "kuaishou-drama": "kdj.kuaishou.com",
  "weibo-drama": "duanju.mcn.weibo.com",
  "qq-drama": "aishortdrama.qq.com",
  "tencent-huolong-drama": "mp.v.qq.com",
  "iqiyi-drama": "creator.iqiyi.com",
  "baidu-drama": "duanju.baidu.com",
  "douyin-drama": "www.shortdramas.com",
  "tiktok-drama": "www.tiktokdramacenter.com",
  "pinduoduo-drama": "mcn.pinduoduo.com",
  "youtube-drama": "studio.youtube.com",
};

const signedInPaths: Record<string, string> = {
  "wechat-drama": "/platform/playlet",
  "wechat-miniprogram-drama": "/wxamp/index",
  "meituan-drama": "/new/publishVideo",
  "taobao-drama": "/page/unify/collection",
  "kuaishou-drama": "/page/content/content-management",
  "weibo-drama": "/content/series/publish",
  "qq-drama": "/cpplatform#/drama/add",
  "tencent-huolong-drama": "/kairos/album/create",
  "iqiyi-drama": "/comicPlay/project/create",
  "baidu-drama": "/builder/rc/playletPlat/content",
  "douyin-drama": "/page/copyright/short-play/",
  "tiktok-drama": "/series/draft",
  "pinduoduo-drama": "/home/shortplayManage",
  "youtube-drama": "/channel/UCtest",
};

// Exercise the actual packaged IPC and Chromium profiles with local HTML only.
// Only the native display and external requests are replaced for this test.
async function offlineBrowser(app: ElectronApplication) {
  return app.evaluateHandle(() => {
    const { chromium } = globalThis.require("playwright") as typeof import("playwright");
    // Standalone saved-session checks must also stay offline.
    globalThis.require("playwright").request.newContext = async () => {
      throw Error("offline fixture");
    };
    const launch = chromium.launchPersistentContext.bind(chromium);
    const sessions: { directory: string; context: BrowserContext; visible: boolean; channel?: string }[] = [];
    chromium.launchPersistentContext = async (directory, options) => {
      const context = await launch(directory, { channel: "chromium", headless: true, offline: true, viewport: null });
      await context.route("**/*", route => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: "<title>平台</title><body>测试登录<script>document.title='网站改写的标题'</script></body>",
      }));
      sessions.push({ directory, context, visible: options?.headless === false, channel: options?.channel });
      return context;
    };
    const accountRequests: string[] = [];
    globalThis.fetch = (async input => {
      const address = typeof input === "string" ? input : "url" in input ? input.url : input.href;
      if (!/\/(?:taobao|baidu|douyin)\/accountConfig\/page/.test(address)) {
        return Response.json({ code: 0, data: null });
      }
      accountRequests.push(address);
      const rows = [
        { id: 1, accountId: "00123-A", accountName: "后端名称", rpaProfileKey: "profile-key", status: "ON" },
        { id: 2, accountId: "server-only", accountName: "仅实例", status: "ON" },
      ];
      return Response.json({ code: 0, data: { total: rows.length, data: rows } });
    }) as typeof fetch;
    return { sessions, accountRequests, executable: chromium.executablePath() };
  });
}

test("the real Douyin instance takes over a collection login, shares a live tab and keeps its backend name", {
  skip: !existsSync(desktopEntry), timeout: 90_000,
}, async t => {
  const { directory, launch } = await isolatedDesktop(t);
  await mkdir(path.join(directory, "materials"));
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const fixture = await offlineBrowser(app);
    const invoke = (channel: string, ...args: unknown[]) => page.evaluate(
      ({ channel, args }) => (window as unknown as IpcWindow).ipcRenderer.invoke("douyin-drama:" + channel, ...args),
      { channel, args },
    );
    const accountId = "00123-A";
    const account = { accountId, accountName: "手动添加的名称", cron: null };
    await invoke("collection-accounts:add", account);
    await invoke("collection-accounts:login", accountId);
    await fixture.evaluate(async f => {
      const context = f.sessions[0]!.context;
      const page = context.pages()[0]!;
      await page.waitForLoadState("domcontentloaded");
      await context.addCookies([{ name: "test-session", value: "collection", httpOnly: true, url: page.url() }]);
      await page.evaluate(() => localStorage.setItem("test-login", "collection"));
    });
    const status = await invoke("service:start", [accountId]);
    assert.equal(status.accounts[0].accountName, "后端名称");
    assert.equal(status.accounts.length, 1);
    assert.equal(status.running, true);
    const result = await fixture.evaluate(async f => {
      const { context, directory } = f.sessions.at(-1)!;
      const page = context.pages()[0]!;
      const before = await context.cookies();
      await page.evaluate(() => localStorage.setItem("test-instance", "updated"));
      return {
        profileMatch: directory === f.sessions[0]!.directory,
        marker: await page.evaluate(() => localStorage.getItem("test-login")),
        session: before.find(cookie => cookie.name === "test-session")?.value,
      };
    });
    assert.deepEqual(result, { profileMatch: true, marker: "collection", session: "collection" });
    await invoke("collection-accounts:login", accountId);
    const tabs = await fixture.evaluate(async f => {
      const pages = f.sessions.at(-1)!.context.pages();
      const tab = pages.at(-1)!;
      await tab.waitForLoadState("domcontentloaded");
      return {
        launches: f.sessions.length, titles: await Promise.all(pages.map(page => page.title())),
        marker: await tab.evaluate(() => localStorage.getItem("test-instance")),
      };
    });
    assert.equal(tabs.launches, 2);
    assert.equal(tabs.titles.length, 2);
    assert.match(tabs.titles[0]!, /后端名称/);
    assert.equal(tabs.titles[1], accountId + " - " + account.accountName);
    assert.equal(tabs.marker, "updated");
    assert.deepEqual(await invoke("collection-accounts:list"), [account]);
    await invoke("collection-accounts:update", accountId, { accountName: "采集改名", cron: "0 9 * * 1" });
    const titles = await fixture.evaluate(async f => {
      const pages = f.sessions.at(-1)!.context.pages();
      await pages[1]!.waitForFunction(() => document.title === "00123-A - 采集改名", undefined, { timeout: 4_000 });
      return Promise.all(pages.map(tab => tab.title()));
    });
    assert.deepEqual(titles, [tabs.titles[0], "00123-A - 采集改名"]);
    assert.deepEqual(await invoke("collection-accounts:delete", accountId), []);
    assert.deepEqual(await invoke("collection-accounts:status"), []);
    const retained = await fixture.evaluate(async f => {
      const { context } = f.sessions.at(-1)!;
      return { pages: context.pages().length, session: (await context.cookies()).some(cookie => cookie.name === "test-session") };
    });
    assert.deepEqual(retained, { pages: 2, session: true });
    await invoke("collection-accounts:add", account);
    await invoke("collection-accounts:login", accountId);
    assert.equal(await fixture.evaluate(f => f.sessions.length), 2);
    await invoke("service:stop");
    await fixture.dispose();
  } finally {
    await app.close();
  }
});

test("a desktop restart restores the login and backend profile mapping without loading the instance list again", {
  skip: !existsSync(desktopEntry), timeout: 90_000,
}, async t => {
  const { directory, launch } = await isolatedDesktop(t);
  let app = await launch();
  const account = { accountId: "00123-A", accountName: "本地账号", cron: null };
  try {
    let page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const invoke = (action: string, ...args: unknown[]) => page.evaluate(
      ({ action, args }) => (window as unknown as IpcWindow).ipcRenderer.invoke("baidu-drama:" + action, ...args),
      { action, args },
    );
    let fixture = await offlineBrowser(app);
    await invoke("accounts:list");
    await invoke("collection-accounts:add", account);
    await invoke("collection-accounts:login", account.accountId);
    await fixture.evaluate(async f => {
      const { context } = f.sessions[0]!;
      const tab = context.pages()[0]!;
      await tab.waitForLoadState("domcontentloaded");
      await context.addCookies([{ name: "restart-session", value: "test", url: tab.url(), httpOnly: true }]);
      await tab.evaluate(() => {
        localStorage.setItem("restart-local", "test");
        history.replaceState(null, "", "/builder/rc/playletPlat/content");
        document.body.innerText = "内容管理";
      });
    });
    assert.deepEqual(await invoke("collection-accounts:status"), [
      { accountId: account.accountId, state: "logged-in", active: true },
    ]);
    await fixture.dispose();
    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    fixture = await offlineBrowser(app);
    assert.deepEqual(await invoke("collection-accounts:list"), [account]);
    assert.deepEqual(await invoke("collection-accounts:status"), [
      { accountId: account.accountId, state: "last-logged-in", active: false },
    ]);
    assert.equal(await fixture.evaluate(f => f.sessions.length), 0);
    await invoke("collection-accounts:login", account.accountId);
    const restored = await fixture.evaluate(async f => {
      const { context, directory } = f.sessions[0]!;
      const tab = context.pages()[0]!;
      await tab.waitForLoadState("domcontentloaded");
      return {
        requests: f.accountRequests.length, directory, title: await tab.title(),
        session: (await context.cookies()).find(cookie => cookie.name === "restart-session")?.value,
        local: await tab.evaluate(() => localStorage.getItem("restart-local")),
      };
    });
    assert.deepEqual(restored, {
      requests: 0, title: "00123-A - 本地账号", session: "test", local: "test",
      directory: path.join(directory, "runs", "baidu-drama", "auth", "accounts", "profile-key", "chromium-profile"),
    });
    await fixture.dispose();
  } finally {
    await app.close();
  }
});

test("a collection login created before the backend binding stays usable, and TikTok can reuse its default instance", {
  skip: !existsSync(desktopEntry), timeout: 90_000,
}, async t => {
  const { directory, launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const fixture = await offlineBrowser(app);
    const invoke = (channel: string, ...args: unknown[]) => page.evaluate(
      ({ channel, args }) => (window as unknown as IpcWindow).ipcRenderer.invoke(channel, ...args), { channel, args },
    );
    const accountId = "00123-A";
    const local = { accountId, accountName: "采集名称", cron: null };
    for (const platform of ["baidu-drama", "taobao-drama"]) {
      const base = platform + ":collection-accounts:";
      await invoke(base + "add", local);
      await invoke(base + "login", accountId);
      const before = await fixture.evaluate(async f => {
        const { context, directory } = f.sessions.at(-1)!;
        const page = context.pages()[0]!;
        await page.waitForLoadState("domcontentloaded");
        await page.evaluate(() => localStorage.setItem("test-local", "preserved"));
        await context.close();
        return directory;
      });
      await invoke(platform + ":accounts:list");
      await invoke(base + "login", accountId);
      const reopened = await fixture.evaluate(async f => {
        const { context, directory } = f.sessions.at(-1)!;
        const page = context.pages()[0]!;
        await page.waitForLoadState("domcontentloaded");
        const marker = await page.evaluate(() => localStorage.getItem("test-local"));
        await context.close();
        return { directory, marker };
      });
      assert.deepEqual(reopened, { directory: before, marker: "preserved" });
      await invoke(base + "add", { ...local, accountId: "profile-key" });
      await assert.rejects(invoke(base + "login", "profile-key"), /已绑定其他账号/);
    }
    const base = "tiktok-drama:collection-accounts:";
    await invoke(base + "add", { ...local, accountId: "default" });
    await invoke(base + "login", "default");
    assert.equal(await fixture.evaluate(f => f.sessions.at(-1)!.directory),
      path.join(directory, "runs", "tiktok-drama", "auth", "accounts", "default", "chromium-profile"));
    await fixture.dispose();
  } finally {
    await app.close();
  }
});

test("interactive login uses the saved ID and name, instance profile and no account list mutations", {
  skip: !existsSync(desktopEntry), timeout: 150_000,
}, async t => {
  const { directory, launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const fixture = await offlineBrowser(app);
    const invoke = (channel: string, ...args: unknown[]) => page.evaluate(
      ({ channel, args }) => (window as unknown as IpcWindow).ipcRenderer.invoke(channel, ...args), { channel, args },
    );
    await invoke("youtube-drama:config:save", { browserExecutablePath: await fixture.evaluate(f => f.executable), proxy: "" });
    const accountId = "00123-A";
    let count = 0;
    for (const [platform, host] of Object.entries(hosts)) {
      const accountName = "星河 '测试' " + count;
      const lookup = platform === "taobao-drama" || platform === "baidu-drama";
      const server = lookup ? await invoke(platform + ":accounts:list") : null;
      const rows = server?.accounts ?? server;
      if (lookup) assert.deepEqual(rows.map((item: { accountId: string }) => item.accountId), [accountId, "server-only"]);
      const before = await fixture.evaluate(f => f.accountRequests.length);
      const base = platform + ":collection-accounts:";
      const local = { accountId, accountName, cron: null };
      assert.deepEqual(await invoke(base + "add", local), [local]);
      const status = async (state: string, active: boolean) => {
        assert.deepEqual(await invoke(base + "status"), [{ accountId, state, active }], platform + " " + state);
      };
      await status("not-logged-in", false);
      if (platform === "wechat-drama") {
        await page.getByRole("tab", { name: "采集", exact: true }).click();
        const button = page.getByRole("table", { name: "采集账号列表" }).getByRole("button", { name: "登录" });
        await button.click();
        await button.waitFor();
      }
      // The IPC must ignore parameters other than the stored account ID.
      await invoke(base + "login", accountId, { title: "not the title", url: "https://example.invalid/" });
      const opened = await fixture.evaluate(async f => {
        const { context, directory, visible } = f.sessions.at(-1)!;
        const tab = context.pages()[0]!;
        await tab.waitForLoadState("domcontentloaded");
        const result = { directory, visible, count: f.sessions.length, tabs: context.pages().length,
          title: await tab.title(), url: tab.url(), requests: f.accountRequests.length };
        return result;
      });
      const root = path.join(directory, "runs", platform);
      const expected = platform === "youtube-drama"
        ? path.join(root, "browser-profiles-v2", "accounts", accountId)
        : path.join(root, "auth", "accounts",
          lookup ? "profile-key" : accountId, "chromium-profile");
      assert.equal(opened.directory, expected, platform);
      assert.equal(opened.visible, true, platform);
      if (platform === "qq-drama") {
        assert.equal(await fixture.evaluate(f => f.sessions.at(-1)!.channel), "chromium");
        assert.equal(opened.url, "https://" + host + signedInPaths[platform]);
      }
      assert.equal(opened.count, ++count, platform);
      assert.equal(opened.tabs, 1, platform);
      assert.equal(new URL(opened.url).origin, "https://" + host, platform);
      assert.equal(opened.title, accountId + " - " + accountName, platform);
      assert.equal(opened.requests, before);
      if (platform === "wechat-drama") {
        // Reaching the workspace URL without seeing its UI proves nothing.
        await status("unknown", true);
      }
      const setBody = (text: string) => fixture.evaluate(async (f, value) => {
        const tab = f.sessions.at(-1)!.context.pages()[0]!;
        await tab.evaluate(value => { document.body.textContent = value; }, value);
      }, text);
      if (platform === "baidu-drama") {
        await setBody("切换\n去工作台\n功能导航");
        await status("logged-in", true);
      }
      await setBody("请扫码登录");
      await status("login-required", true);
      if (platform === "wechat-drama") {
        const table = page.getByRole("table", { name: "采集账号列表" });
        await table.getByText("需登录", { exact: true }).waitFor({ timeout: 6_000 });
      }
      await setBody("请完成安全验证");
      await status("verification-required", true);
      if (platform === "douyin-drama") {
        await setBody("退出登录");
        await status("logged-in", true);
        await setBody("");
        await status("logged-in", true);
        await fixture.evaluate(async f => {
          const tab = f.sessions.at(-1)!.context.pages()[0]!;
          await tab.goto("https://unrelated.example.test/page/workspace");
        });
        await setBody("退出登录");
        await status("unknown", true);
      }
      await fixture.evaluate(async (f, route) => {
        const tab = f.sessions.at(-1)!.context.pages()[0]!;
        await tab.goto(route, { waitUntil: "domcontentloaded" });
        if (new URL(route).hostname === "aishortdrama.qq.com") {
          await tab.context().addCookies(["csrf_token", "access_token"].map(name => ({ name, value: "test", url: route })));
        }
      }, "https://" + host + signedInPaths[platform]);
      await setBody("内容管理");
      await status("logged-in", true);
      if (platform === "wechat-drama") {
        const table = page.getByRole("table", { name: "采集账号列表" });
        await table.getByText("已登录", { exact: true }).waitFor({ timeout: 6_000 });
      }
      await setBody("登录已过期，请重新登录");
      await status("login-required", true);
      await setBody("内容管理");
      await status("logged-in", true);
      await fixture.evaluate(f => f.sessions.at(-1)!.context.close());
      await status("last-logged-in", false);
      assert.equal(await fixture.evaluate(f => f.accountRequests.length), before);
      assert.deepEqual(await invoke(base + "list"), [local]);
      if (lookup) assert.deepEqual(await invoke(platform + ":accounts:list"), server);
    }
    await fixture.dispose();
  } finally {
    await app.close();
  }
});
