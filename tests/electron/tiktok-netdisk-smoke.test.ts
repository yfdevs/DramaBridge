import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { _electron } from "playwright";

const require = createRequire(import.meta.url);
test(
  "WeChat and TikTok restore transfer checkpoints, report links and resume polling",
  { timeout: 60000 },
  async () => {
    const root = process.cwd(),
      cache = path.join(root, ".cache");
    await mkdir(cache, { recursive: true });
    const directory = await mkdtemp(path.join(cache, "transfer-platform-smoke-"));
    const bootstrap = path.join(directory, "bootstrap.mjs");
    await writeFile(
      bootstrap,
      `
    import { app, safeStorage } from 'electron';
    import { mkdirSync } from 'node:fs';
    import Store from 'electron-store';
    const directory = ${JSON.stringify(directory)};
    mkdirSync(directory + '/profile', { recursive: true });
    app.setPath('userData', directory + '/profile');
    app.on('browser-window-created', (_event, window) => window.hide());
    const baseUrl = 'https://transfer-test.invalid';
    const config = new Store({ name: 'global-app-config' });
    config.set('config', { runDataRoot: directory + '/runs', localMaterialRoot: directory + '/materials',
      aiModel: 'test-model', aiBaseURL: 'https://unused.invalid', aiApiKeyCiphertext: '',
      backendBaseUrl: baseUrl, backendUsername: 'test-user' });
    app.once('ready', () => config.set('config.backendPasswordCiphertext', safeStorage.encryptString('test-password').toString('base64')));
    const platforms = ['wechat-drama', 'tiktok-drama'];
    for (const [index, platform] of platforms.entries()) {
      new Store({ name: platform + '-transfer-reports' }).set('checkpoint', {
        baseUrl, identity: { accountTaskId: index + 1, workerId: platform, attemptCount: 1 },
        report: { rpaStatus: 'SUCCESS', resultJson: { shareUrl: 'https://pan.baidu.com/s/1result?pwd=1234' } },
      });
    }
    globalThis.__transferSmoke = { reports: [], polls: [] };
    globalThis.fetch = async (request, init) => {
      const url = new URL(typeof request === 'string' ? request : request.url ?? request);
      if (url.origin !== baseUrl) throw new Error('Unexpected origin: ' + url.origin);
      const reply = data => Response.json({ code: 0, data });
      if (url.pathname === '/user/login') return reply({ tokenValue: 'test-token' });
      const body = JSON.parse(init.body);
      if (url.pathname === '/dramaAiRpa/transfer/rpa/report') {
        globalThis.__transferSmoke.reports.push(body);
        return reply(null);
      }
      if (url.pathname === '/dramaAiRpa/transfer/task/page') {
        globalThis.__transferSmoke.polls.push(body.platform);
        return reply({ total: 0, data: [] });
      }
      throw new Error('Unexpected request: ' + url.pathname);
    };
    await import(${JSON.stringify(pathToFileURL(path.join(root, "dist-electron/main.js")).href)});
  `,
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (pair): pair is [string, string] =>
          typeof pair[1] === "string" && pair[0] !== "ELECTRON_RUN_AS_NODE",
      ),
    );
    const app = await _electron.launch({
      executablePath: require("electron"),
      args: [bootstrap],
      env,
      timeout: 15000,
    });
    try {
      const page = await app.firstWindow();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.waitForSelector(".app-workspace");
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.setSize(1100, 760),
      );
      for (const [route, channel] of [
        ["/wechat-drama/recreation", "wechat-drama:recreation"],
        ["/tiktok-drama/netdisk", "tiktok-drama:netdisk"],
      ]) {
        await page.evaluate((route) => {
          location.hash = route;
        }, route);
        const start = page.getByRole("button", { name: "开始", exact: true });
        await start.waitFor();
        assert.ok((await start.boundingBox())!.height <= 28);
        await start.click();
        await page.waitForFunction(
          async (channel) => {
            const state = await window.ipcRenderer.invoke(channel + ":workspace");
            if (state.error) throw new Error(state.error);
            return state.completed === 1;
          },
          channel,
        );
        await page.getByText("等待新任务", { exact: true }).waitFor();
        const state = await page.evaluate((channel) => window.ipcRenderer.invoke(channel + ":workspace"), channel);
        assert.equal(state.failed, 0);
        assert.equal(state.completed, 1);
        const stopped = await page.evaluate(
          (channel) => window.ipcRenderer.invoke(channel + ":pause"),
          channel,
        );
        assert.equal(stopped.running, false);
        assert.equal(stopped.stopping, false);
      }
      const snapshot = await app.evaluate(() => (globalThis as any).__transferSmoke);
      assert.deepEqual([...new Set(snapshot.polls)].sort(), ["tiktok-drama", "wechat-drama"]);
      assert.deepEqual(snapshot.reports.map((report: any) => [
        report.workerId, report.accountTaskId, report.attemptCount, report.rpaStatus, report.resultJson.shareUrl,
      ]), [
        ["wechat-drama", 1, 1, "SUCCESS", "https://pan.baidu.com/s/1result?pwd=1234"],
        ["tiktok-drama", 2, 1, "SUCCESS", "https://pan.baidu.com/s/1result?pwd=1234"],
      ]);
      assert.deepEqual(errors, []);
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
