import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import ExcelJS from "exceljs";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

async function file(rows: (string | number)[][]) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("明细").addRows(rows);
  return Buffer.from(await book.xlsx.writeBuffer()).toString("base64");
}

test("Baidu IPC posts complete drama list and profit playback exports to separate endpoints", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const files = {
    converted: await file([]),
    plays: await file([["短剧名称", "时间", "累计获利播放量"], ["同名", "2026-12-01", 2], ["同名", "2026-12-02", 7]]),
  };
  const { launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    await app.evaluate(({ safeStorage }, files) => {
      const { default: Store } = globalThis.require("electron-store") as typeof import("electron-store");
      const config = new Store({ name: "global-app-config" });
      config.set("config.collectionBaseUrl", "http://127.0.0.1:9091");
      config.set("config.collectionUsername", "demo");
      config.set("config.collectionPasswordCiphertext", safeStorage.encryptString("test").toString("base64"));
      new Store({ name: "baidu-drama-config" }).set("config.apiBaseUrl", "http://127.0.0.1:1");
      const { request } = globalThis.require("playwright");
      request.newContext = async () => ({
        async storageState() { return { cookies: [{ name: "example" }] }; },
        async dispose() {},
        async post(_url: string, { form }: { form: { is_pay2free_playlet: number } }) {
          return { ok() { return true; }, async dispose() {}, async json() {
            return { errno: 0, data: { id: form.is_pay2free_playlet + 1 } };
          } };
        },
        async get(url: string, { params }: { params: { id: number } }) {
          if (url.endsWith("/lists")) return {
            ok() { return true; }, async dispose() {}, async json() {
              return { errno: 0, data: {
                page: { currentPage: 1, pageSize: 20, totalPage: 1, totalCount: 1 },
                list: [{ nid: "001", title: "示例", unhuman_playlet: 1, status: "publish" }],
              } };
            },
          };
          if (url.endsWith("/download_task")) return {
            ok() { return true; }, async dispose() {}, async json() {
              return { errno: 0, data: { task_status_en: "completed", result_url: "https://bj.bcebos.com/report/" + params.id } };
            },
          };
          return {
            ok() { return true; }, async dispose() {},
            async body() { return Buffer.from(url.endsWith("/2") ? files.converted : files.plays, "base64"); },
          };
        },
      });
      let listReceived = false;
      globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/b/auth/login") return Response.json({ message: "OK", data: { tokenName: "Authorization", tokenValue: "test" } });
        const body = JSON.parse(String(init?.body));
        if (body.accountId !== "demo" || new Headers(init?.headers).get("Authorization") !== "test") throw new Error("invalid auth");
        if (path === "/api/b/baidu/collection/dramas") {
          listReceived = body.dramas[0].seriesId === "001" && body.dramas[0].contentType === "漫剧";
        } else if (path !== "/api/b/baidu/collection/playbacks" || !listReceived || !body.collectedOn
          || body.metric !== "cumulative_profit_play_count" || body.playbacks.length !== 2 || body.playbacks[0].playCount !== 2
          || body.playbacks[1].playCount !== 7 || "daily" in body.playbacks[0]) {
          throw new Error("invalid cumulative report");
        }
        return Response.json({ code: 0, data: true });
      };
    }, files);
    const result = await page.evaluate(async () => {
      const { ipcRenderer } = window as unknown as IpcWindow;
      await ipcRenderer.invoke("baidu-drama:collection-accounts:add", { accountId: "demo", accountName: "示例", cron: null });
      return ipcRenderer.invoke("baidu-drama:collection:run", "demo");
    });
    assert.equal(result.dramaCount, 1);
    assert.equal(result.playbackCount, 2);
  } finally {
    await app.close();
  }
});

test("Baidu home login updates the table, collects in the same tab and checks the saved session after closing", {
  skip: !existsSync(desktopEntry), timeout: 60_000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(9_000);
    await page.waitForSelector(".app-workspace");
    const fixture = await app.evaluateHandle(({ safeStorage }, report) => {
      const { default: Store } = globalThis.require("electron-store") as typeof import("electron-store");
      const config = new Store({ name: "global-app-config" });
      config.set("config.collectionBaseUrl", "http://127.0.0.1:9091");
      config.set("config.collectionUsername", "demo");
      config.set("config.collectionPasswordCiphertext", safeStorage.encryptString("test").toString("base64"));
      const { chromium, request } = globalThis.require("playwright");
      const launch = chromium.launchPersistentContext.bind(chromium);
      const data = {
        page: { currentPage: 1, pageSize: 20, totalPage: 1, totalCount: 1 },
        list: [{ nid: "001", title: "示例", unhuman_playlet: 1, status: "publish" }],
      };
      const state = { tab: undefined as import("playwright").Page | undefined,
        mode: "direct", portalLoads: 0, expires: false, exports: 0, uploaded: 0, pathCookie: false };
      const { offline } = { async offline(ctx: import("playwright").BrowserContext) {
        await ctx.route("**/*", async (route: import("playwright").Route) => {
          const req = route.request();
          const path = new URL(req.url()).pathname;
          if (req.resourceType() === "document") {
            if (path === "/builder/rc/playletPlat/content") {
              state.portalLoads++;
              return route.fulfill({ contentType: "text/html; charset=utf-8", body: `<body>
                <li class="cheetah-pagination-item-active" title="1"></li>
                <li title="下一页" aria-disabled="false"><button onclick="loadPage(2)">下一页</button></li>
                <script>function loadPage(n) {
                  fetch('/pcui/article/lists?type=video_set&platform_type=playlet&is_playlet=1&currentPage='+n+'&pageSize=10&search=&collection=')
                } loadPage(1)</script></body>` });
            }
            state.tab = req.frame().page();
            return route.fulfill({ contentType: "text/html; charset=utf-8", body: "<body>请扫码登录</body>" });
          }
          if (path === "/pcui/article/lists") {
            const signedIn = !state.expires && (await req.headerValue("cookie"))?.includes("example=valid");
            if (signedIn && state.mode !== "direct") {
              const params = new URL(req.url()).searchParams;
              if (params.get("pageSize") === "20") return route.fulfill({ json: { errno: 10001402 } });
              if (state.mode === "portal-error") return route.fulfill({ json: { errno: "10001402" } });
              const currentPage = Number(params.get("currentPage"));
              return route.fulfill({ json: { errno: 0, data: {
                page: { currentPage, pageSize: 10, totalPage: 2, totalCount: 11 },
                list: Array.from({ length: currentPage === 1 ? 10 : 1 }, (_, i) =>
                  ({ ...data.list[0], nid: String((currentPage - 1) * 10 + i + 1) })),
              } } });
            }
            return route.fulfill({ json: signedIn ? { errno: 0, data } : { errno: 20040001 } });
          }
          if (path === "/cms-ui/common/download" && req.method() === "POST") {
            return route.fulfill({ json: { errno: 0, data: { id: ++state.exports } } });
          }
          if (path === "/cms-ui/common/download_task") {
            return route.fulfill({ json: { errno: 0, data: {
              task_status_en: "completed", result_url: "https://example.bcebos.com/report",
            } } });
          }
          return route.fulfill({ body: "" });
        });
        return ctx;
      } };
      chromium.launchPersistentContext = async (directory: string) =>
        offline(await launch(directory, { channel: "chromium", headless: true, offline: true }));
      const headless = chromium.launch.bind(chromium);
      chromium.launch = async (options: { headless: boolean }) => {
        if (!options.headless) throw Error("portal check must be hidden");
        const browser = await headless(options);
        return {
          async newPage({ storageState }: { storageState: object }) {
            const ctx = await offline(await browser.newContext({ storageState, offline: true }));
            return ctx.newPage();
          },
          close() { return browser.close(); },
        };
      };
      request.newContext = async (opts: { storageState: string | { cookies: { name: string }[] } }) => {
        const snapshot = opts.storageState;
        const saved = typeof snapshot === "string";
        if (!saved) state.pathCookie = snapshot.cookies.some(c => c.name === "example");
        return {
          async dispose() {}, async storageState() { return saved ? { cookies: [{ name: "example" }] } : snapshot; },
          async get(url: string) {
            if (url.endsWith("/lists") && saved) return { ok() { return true; }, dispose() {},
              async json() { return state.expires ? { errno: 20040001 } : { errno: 0, data }; } };
            if (url !== "https://example.bcebos.com/report") throw Error("wrong transport");
            return { ok() { return true; }, dispose() {}, async body() { return Buffer.from(report, "base64"); } };
          },
        };
      };
      globalThis.fetch = async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/auth/login")) return Response.json({ data: { tokenName: "Authorization", tokenValue: "demo" } });
        if (path.includes("/collection/")) state.uploaded++;
        return Response.json({ code: 0, data: true });
      };
      return state;
    }, await file([]));
    const invoke = (action: string, ...args: unknown[]) => page.evaluate(({ action, args }) =>
      (window as unknown as IpcWindow).ipcRenderer.invoke("baidu-drama:" + action, ...args), { action, args });
    await invoke("collection-accounts:add", { accountId: "demo", accountName: "演示账号" });
    await page.locator('.app-sidebar-content a[href="#/baidu-drama/service"]').click();
    await page.getByRole("tab", { name: "采集", exact: true }).click();
    const row = page.getByRole("row").filter({ hasText: "演示账号" });
    await row.getByRole("button", { name: "登录", exact: true }).click();
    await row.getByText("需登录", { exact: true }).waitFor();
    await fixture.evaluate(async f => {
      await f.tab!.context().addCookies([{ name: "example", value: "valid", domain: "duanju.baidu.com", path: "/pcui/" }]);
      await f.tab!.evaluate(async () => {
        document.body.innerText = "切换\n去工作台";
        await fetch("/login-finished");
      });
    });
    await row.getByText("已登录", { exact: true }).waitFor();
    const result = await invoke("collection:run", "demo");
    assert.equal(result.dramaCount, 1);
    assert.deepEqual(await fixture.evaluate(f => [f.exports, f.uploaded, f.pathCookie]), [2, 2, true]);
    await fixture.evaluate(f => { f.mode = "portal"; });
    await row.getByRole("button", { name: "手动采集", exact: true }).click();
    await page.getByText("演示账号 已导入 11 部短剧", { exact: true }).first().waitFor();
    assert.deepEqual(await fixture.evaluate(f => [f.exports, f.uploaded, f.portalLoads, f.tab!.context().pages().length]), [4, 4, 2, 1]);
    await fixture.evaluate(f => { f.mode = "portal-error"; });
    await assert.rejects(invoke("collection:run", "demo"), /10001402/);
    assert.deepEqual(await fixture.evaluate(f => [f.exports, f.uploaded, f.portalLoads, f.tab!.context().pages().length]), [4, 4, 3, 1]);
    await fixture.evaluate(f => { f.mode = "direct"; f.expires = true; });
    const expired = assert.rejects(invoke("collection:run", "demo"), /登录窗口已关闭/);
    await row.getByText("需登录", { exact: true }).waitFor();
    await fixture.evaluate(f => f.tab!.context().close());
    await expired;
    assert.deepEqual(await invoke("collection-accounts:status"), [{ accountId: "demo", active: false, state: "login-required" }]);
    await fixture.dispose();
  } finally {
    await app.close();
  }
});
