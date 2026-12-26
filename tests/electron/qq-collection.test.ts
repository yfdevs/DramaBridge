import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { qqDramaBrowserLaunchOptions } from "../../packages/qq-drama-automation/src/automation/browser-session";
import { QQ_DRAMA_ADD_URL } from "../../packages/qq-drama-automation/src/shared/constants";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";
import type { ElectronApplication, Page } from "playwright";

async function readCollectionTrace(app: ElectronApplication, page: Page, keyword: string) {
  const { urls } = await page.evaluate(() => (window as unknown as IpcWindow).ipcRenderer.invoke("app:mcp:status"));
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
  const response = await fetch(urls[0], {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "diagnostic_errors",
      arguments: { platform: "app", includeWarnings: true, includeCollectionInfo: true, keyword, limit: 100 } } }),
  });
  const { result } = await response.json();
  assert.ok(result.structuredContent, JSON.stringify(result.content));
  return result.structuredContent.entries as Array<{
    runId: string; message: string; stage: string; loginState: string; elapsedMs: number; stageMs: number;
    dramaCount: number; playbackCount: number; trigger: string; reason: string;
  }>;
}

test("QQ waits for the workspace before probing even when login cookies change", {
  skip: !existsSync(desktopEntry), timeout: 45_000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const fixture = await app.evaluateHandle(() => {
      const { chromium, request } = globalThis.require("playwright");
      const launch = chromium.launchPersistentContext.bind(chromium);
      const state = { probes: 0, context: undefined as import("playwright").BrowserContext | undefined };
      chromium.launchPersistentContext = async (dir: string) => {
        const context = await launch(dir, { channel: "chromium", headless: true, offline: true });
        await context.route("**/*", (route: import("playwright").Route) =>
          route.fulfill({ contentType: "text/html; charset=utf-8", body: "<body>手机号登录 操作繁忙</body>" }));
        state.context = context;
        return context;
      };
      request.newContext = async () => {
        state.probes++;
        throw Error("workspace probe");
      };
      return state;
    });
    const invoke = (action: string, arg: unknown) => page.evaluate(({ action, arg }) =>
      (window as unknown as IpcWindow).ipcRenderer.invoke("qq-drama:" + action, arg), { action, arg });
    await invoke("collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null });
    await invoke("collection-accounts:login", "demo");
    const status = async () => (await invoke("collection-accounts:status", undefined))[0].state;
    await fixture.evaluate(async s => {
      await s.context!.pages()[0].getByText(/操作繁忙/).waitFor();
      await s.context!.addCookies([{ name: "csrf_token", value: "temporary", url: "https://aishortdrama.qq.com" }]);
    });
    assert.equal(await fixture.evaluate(s => s.context!.pages()[0].url()), QQ_DRAMA_ADD_URL);
    assert.equal(await status(), "login-required");
    await fixture.evaluate(s => s.context!.pages()[0].evaluate(() => { location.hash = "/login"; }));
    const run = assert.rejects(invoke("collection:run", "demo"), /验证操作过于频繁/);
    void run.catch(() => undefined);
    await page.waitForTimeout(1300);
    assert.equal((await invoke("collection-accounts:status", undefined))[0].progress, "待登录");
    assert.equal(await fixture.evaluate(s => s.probes), 0);
    await fixture.evaluate(async s => {
      await s.context!.addCookies([{ name: "csrf_token", value: "changed", url: "https://aishortdrama.qq.com" }]);
      await s.context!.pages()[0].evaluate(() => {
        const frame = document.createElement("iframe");
        frame.title = "安全验证";
        document.body.append(frame);
      });
    });
    assert.equal(await status(), "verification-required");
    await page.waitForTimeout(1300);
    assert.equal((await invoke("collection-accounts:status", undefined))[0].progress, "待验证");
    assert.equal(await fixture.evaluate(s => s.probes), 0);
    await fixture.evaluate(s => s.context!.pages()[0].evaluate(() => {
      document.querySelector("iframe")!.contentDocument!.body.innerText = "您的操作过于频繁，请稍后再试";
    }));
    await run;
    assert.equal(await status(), "rate-limited");
    assert.equal((await invoke("collection-accounts:status", undefined))[0].progress, undefined);
    await assert.rejects(invoke("collection:run", "demo"), /验证操作过于频繁/);
    assert.equal(await fixture.evaluate(s => s.probes), 0);
    await fixture.evaluate(s => s.context!.pages()[0].evaluate(() => {
      document.querySelector("iframe")!.hidden = true;
    }));
    assert.equal(await status(), "login-required");
    const resumed = assert.rejects(invoke("collection:run", "demo"), /workspace probe/);
    void resumed.catch(() => undefined);
    await page.waitForTimeout(1300);
    assert.equal(await fixture.evaluate(s => s.probes), 0);
    await fixture.evaluate(s => s.context!.pages()[0].evaluate(() => {
      location.hash = "/dashboard";
      document.body.innerText = "工作台 漫剧管理 数据中心";
    }));
    assert.equal(await status(), "login-required");
    await fixture.evaluate(s => s.context!.addCookies([
      { name: "access_token", value: "test", url: "https://aishortdrama.qq.com" },
    ]));
    await resumed;
    assert.equal(await fixture.evaluate(s => s.probes), 1);
    await fixture.evaluate(s => s.context!.pages()[0].evaluate(() => {
      location.hash = "/login";
      document.body.innerText = "手机号登录";
    }));
    const interrupted = assert.rejects(invoke("collection:run", "demo"), /登录窗口已关闭/);
    void interrupted.catch(() => undefined);
    for (let retry = 0; retry < 30; retry++) {
      if ((await invoke("collection-accounts:status", undefined))[0].progress === "待登录") break;
      await page.waitForTimeout(150);
    }
    assert.equal((await invoke("collection-accounts:status", undefined))[0].progress, "待登录");
    await fixture.evaluate(s => s.context!.close());
    await interrupted;
    const logs = await readCollectionTrace(app, page, "QQ 漫剧采集");
    const failure = logs.find(item => item.reason?.includes("登录窗口已关闭"));
    assert.ok(failure?.runId);
    const attempt = logs.filter(item => item.runId === failure.runId);
    assert.ok(attempt.some(item => item.message.includes("已复用登录页")));
    const closed = attempt.find(item => /登录浏览器已关闭或断开|登录页已关闭或解绑/.test(item.message));
    assert.ok(closed?.loginState);
    assert.equal(closed.loginState, attempt.find(item => item.message.endsWith("登录页状态变化"))?.loginState);
    assert.ok(attempt.some(item => item.loginState === "login-required"));
    assert.ok(!attempt.some(item => item.stage.includes("上报")));
  } finally {
    await app.close();
  }
});

test("QQ opens only the visible login page when a saved profile has expired", {
  skip: !existsSync(desktopEntry), timeout: 45_000,
}, async t => {
  const { directory, launch } = await isolatedDesktop(t);
  await mkdir(path.join(directory, "runs/qq-drama/auth/accounts/demo/chromium-profile/Default"), { recursive: true });
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const loads = await app.evaluateHandle(() => {
      const { chromium, request } = globalThis.require("playwright");
      const launch = chromium.launchPersistentContext.bind(chromium);
      const loads: string[] = [];
      request.newContext = async () => { throw Error("no saved session"); };
      chromium.launchPersistentContext = async (dir: string, options: { headless: boolean }) => {
        const context = await launch(dir, { channel: "chromium", headless: true, offline: true });
        await context.route("**/*", (route: import("playwright").Route) => {
          if (route.request().isNavigationRequest()) loads.push(options.headless ? "hidden" : "visible");
          return route.fulfill({ contentType: "text/html; charset=utf-8",
            body: '<body><script>location.hash = "/login"</script>操作过于频繁，请稍后再试</body>' });
        });
        return context;
      };
      return loads;
    });
    await assert.rejects(page.evaluate(async () => {
      const { ipcRenderer } = window as unknown as IpcWindow;
      await ipcRenderer.invoke("qq-drama:collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null });
      return ipcRenderer.invoke("qq-drama:collection:run", "demo");
    }), /验证操作过于频繁/);
    assert.deepEqual(await loads.jsonValue(), ["visible"]);
    const [status] = await page.evaluate(() =>
      (window as unknown as IpcWindow).ipcRenderer.invoke("qq-drama:collection-accounts:status"));
    assert.deepEqual(status, { accountId: "demo", active: true, state: "rate-limited" });
  } finally {
    await app.close();
  }
});

test("QQ collection uses the publisher Chromium settings even when publishing runs headless", {
  skip: !existsSync(desktopEntry), timeout: 45_000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const launches = await app.evaluateHandle(() => {
      const { default: Store } = globalThis.require("electron-store") as typeof import("electron-store");
      new Store({ name: "qq-drama-config" }).set({ "config.operationDelaySeconds": "0.25", "config.headless": "true" });
      const { chromium } = globalThis.require("playwright") as typeof import("playwright");
      const attempts: unknown[] = [];
      chromium.launchPersistentContext = async (_, options) => {
        attempts.push(options);
        throw Error(`Chromium distribution '${options?.channel}' is not found`);
      };
      return attempts;
    });
    await assert.rejects(page.evaluate(async () => {
      const { ipcRenderer } = window as unknown as IpcWindow;
      await ipcRenderer.invoke("qq-drama:collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null });
      await ipcRenderer.invoke("qq-drama:collection-accounts:login", "demo");
    }), /找不到浏览器/);
    assert.deepEqual(await launches.jsonValue(), [{
      ...qqDramaBrowserLaunchOptions(250), headless: false, acceptDownloads: true, chromiumSandbox: true,
    }]);
  } finally {
    await app.close();
  }
});

test("QQ IPC switches from seven days to a single day after editing an account", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  let app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const gate = await app.evaluateHandle(({ safeStorage }) => {
      const { default: Store } = globalThis.require("electron-store") as typeof import("electron-store");
      const config = new Store({ name: "global-app-config" });
      config.set("config.collectionBaseUrl", "http://127.0.0.1:9091");
      config.set("config.collectionUsername", "demo");
      config.set("config.collectionPasswordCiphertext", safeStorage.encryptString("test").toString("base64"));
      new Store({ name: "qq-drama-config" }).set("config.apiBaseUrl", "http://127.0.0.1:1");
      const { request } = globalThis.require("playwright");
      request.newContext = async () => ({
        async dispose() {},
        async storageState() { return { cookies: [{ name: "csrf_token", value: "example", domain: "aishortdrama.qq.com" }] }; },
        async post(url: string, { data }: { data: { start_date: string; end_date: string } }) {
          const result = url.endsWith("/drama/list/v1")
            ? { total: 1, dramas: [{ drama_id: "123", title: "示例", episode_count: 8, approval_status: 2,
              has_been_visible: true, episode_agg_status: 1, update_status: 1, uploaded_episode_count: 8, published_episode_count: 8 }] }
            : url.endsWith("/export/v1")
              ? { file_name: data.start_date + "_" + data.end_date + ".csv",
                file_data: Buffer.from("排名,剧目ID,剧名,有效播放量,收藏量,点赞量\n1,123,示例,789,1,2").toString("base64") }
              : { ...data, total: "1" };
          return { ok() { return true; }, async dispose() {}, async json() { return result; } };
        },
      });
      let received = false;
      const expectedSpans = [6, 0, 0, 0];
      const wait = Promise.withResolvers<void>();
      globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/b/auth/login") return Response.json({ message: "OK", data: { tokenName: "Authorization", tokenValue: "test" } });
        const body = JSON.parse(String(init?.body));
        if (body.accountId !== "demo" || new Headers(init?.headers).get("Authorization") !== "test") throw new Error("invalid auth");
        if (path === "/api/b/qq/collection/dramas") {
          const row = body.dramas[0];
          received = row.seriesId === "123" && row.approvalStatus === 2 && row.isOnline === true;
        } else if (path !== "/api/b/qq/collection/playbacks" || !received || Date.parse(body.endDate) - Date.parse(body.startDate) !== expectedSpans.shift()! * 86400000
          || body.metric !== "valid_play_count" || body.playbacks[0].playCount !== 789 || body.playbacks[0].seriesId !== "123") {
          throw new Error("invalid playback");
        }
        if (path.endsWith("/playbacks") && expectedSpans.length === 1) await wait.promise;
        return Response.json({ code: 0, data: true });
      };
      return wait;
    });
    const result = await page.evaluate(async () => {
      const { ipcRenderer } = window as unknown as IpcWindow;
      await ipcRenderer.invoke("qq-drama:collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null });
      const channel = "qq-drama:collection-accounts:login-state";
      let notifications = 0;
      const stages: string[] = [];
      const stop = ipcRenderer.subscribe(channel, () => { notifications++; });
      const stopProgress = ipcRenderer.subscribe("qq-drama:collection-accounts:progress", ({ progress }: { progress?: string }) => {
        stages.push(progress ?? "idle");
      });
      await ipcRenderer.invoke("qq-drama:collection:run", "demo");
      stop();
      stopProgress();
      await ipcRenderer.invoke("qq-drama:collection-accounts:update", "demo", {
        accountName: "示例", cron: null, playbackDays: 1,
      });
      const result = await ipcRenderer.invoke("qq-drama:collection:run", "demo");
      return { ...result, notifications, stages };
    });
    assert.equal(result.dramaCount, 1);
    assert.equal(result.playbackCount, 1);
    assert.equal(result.platform, "qq-drama");
    assert.equal(result.notifications, 1, "a finished collection must not receive later login events");
    assert.deepEqual(result.stages, [
      "排队中…", "检查登录", "连接采集服务", "准备读取数据", "读取剧目", "查播放量", "导出报表",
      "解析报表", "准备上报", "上报剧目", "上报播放量", "idle",
    ]);

    const service = page.locator('.app-sidebar-content a[href="#/qq-drama/service"]');
    const collection = page.getByRole("tab", { name: "采集", exact: true });
    const manual = page.getByRole("button", { name: "手动采集", exact: true });
    const uploading = page.getByRole("cell").getByText("上报播放量", { exact: true });
    await service.click();
    await collection.click();
    await manual.click();
    await uploading.waitFor({ timeout: 5000 });
    assert.ok(await manual.isDisabled());
    assert.equal(await uploading.evaluate(node => getComputedStyle(node).animationName), "pulse");
    await service.click();
    await uploading.waitFor({ state: "hidden" });
    await collection.click();
    await uploading.waitFor({ timeout: 5000 });
    await gate.evaluate(wait => wait.resolve());
    await page.getByRole("cell", { name: "采集成功", exact: true }).waitFor({ timeout: 5000 });
    assert.ok(await manual.isEnabled());
    assert.match(await page.locator("td time").innerText(), /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
    const logs = await readCollectionTrace(app, page, "QQ 漫剧采集");
    const successes = logs.filter(item => item.message === "QQ 漫剧采集导入成功");
    assert.equal(new Set(successes.map(item => item.runId)).size, 3);
    const success = successes[0];
    assert.equal(success.trigger, "手动");
    assert.equal(success.dramaCount, 1);
    assert.equal(success.playbackCount, 1);
    const run = logs.filter(item => item.runId === success.runId).reverse();
    assert.ok(run.every(item => item.elapsedMs >= item.stageMs && item.stageMs >= 0));
    assert.deepEqual(run.filter(item => item.message.endsWith("上报已确认")).map(item => item.stage), ["上报剧目", "上报播放量"]);
    assert.ok(run.some(item => item.message.includes("已读取剧目页")));
    assert.doesNotMatch(JSON.stringify(run), /csrf_token|Authorization|file_data|示例/);
    await page.evaluate(() => (window as unknown as IpcWindow).ipcRenderer.invoke("qq-drama:collection:run", "demo"));
    await manual.waitFor({ timeout: 5000 });
    assert.ok(await manual.isEnabled());
    const [saved] = await page.evaluate(() => (window as unknown as IpcWindow).ipcRenderer.invoke("qq-drama:collection-accounts:results"));
    assert.equal(saved.lastSuccessAt, saved.finishedAt);
    await app.close();
    app = await launch();
    const restored = await app.firstWindow();
    await restored.waitForSelector(".app-workspace");
    assert.deepEqual(await restored.evaluate(() => (window as unknown as IpcWindow).ipcRenderer.invoke("qq-drama:collection-accounts:results")), [saved]);
    assert.deepEqual(await restored.evaluate(() => (window as unknown as IpcWindow).ipcRenderer.invoke("weibo-drama:collection-accounts:results")), []);
  } finally {
    await app.close();
  }
});
