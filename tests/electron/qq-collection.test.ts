import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { qqDramaBrowserLaunchOptions } from "../../packages/qq-drama-automation/src/automation/browser-session";
import { QQ_DRAMA_ADD_URL } from "../../packages/qq-drama-automation/src/shared/constants";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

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
    await fixture.evaluate(s => s.context!.close());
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
  const app = await launch();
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
      "排队中…", "检测中…", "连接中…", "采集中…", "读取剧目", "查播放量", "导出报表",
      "解析报表", "上报中…", "上报剧目", "上报播放量", "idle",
    ]);

    const service = page.locator('.app-sidebar-content a[href="#/qq-drama/service"]');
    const collection = page.getByRole("tab", { name: "采集", exact: true });
    const manual = page.getByRole("button", { name: "手动采集", exact: true });
    const uploading = page.getByRole("button", { name: "上报播放量", exact: true });
    await service.click();
    await collection.click();
    await manual.click();
    await uploading.waitFor({ timeout: 5000 });
    assert.ok(await uploading.isDisabled());
    await service.click();
    await uploading.waitFor({ state: "hidden" });
    await collection.click();
    await uploading.waitFor({ timeout: 5000 });
    await gate.evaluate(wait => wait.resolve());
    await manual.waitFor({ timeout: 5000 });
    assert.ok(await manual.isEnabled());
    await page.evaluate(() => (window as unknown as IpcWindow).ipcRenderer.invoke("qq-drama:collection:run", "demo"));
    await manual.waitFor({ timeout: 5000 });
    assert.ok(await manual.isEnabled());
  } finally {
    await app.close();
  }
});
