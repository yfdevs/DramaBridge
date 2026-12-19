import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { _electron } from "playwright";

const require = createRequire(import.meta.url);
test(
  "WeChat resumes backend polling and TikTok settles its old report before reading Folio",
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
    const { FolioTable, startServer } = await import('@dramabridge/folio');
    const seed = await startServer({ dataDir: directory + '/profile/folio', host: '127.0.0.1', port: 0 });
    const doc = await seed.drive.create({ kind: 'sheet', name: 'TikTok 转存' });
    const table = await FolioTable.open(seed, doc.id, doc.name, ['剧名','集数','原百度链接','单层文件夹链接','处理信息','备注']);
    await table.client.appendRecords(table.worksheetId, [{ 剧名: '协作测试', 集数: '2', 原百度链接: 'invalid', 备注: '同事留言' }]);
    const doc60 = await seed.drive.create({ kind: 'sheet', name: 'TikTok 二创 60%' });
    const table60 = await FolioTable.open(seed, doc60.id, doc60.name, ['剧名','集数','原百度链接','单层文件夹链接','状态','备注','语种']);
    await table60.client.appendRecords(table60.worksheetId, [{ 剧名: '协作测试', 集数: '81', 原百度链接: 'invalid', 语种: '英语' }]);
    await seed.stop();
    new Store({ name: 'folio' }).set('port', 0);
    const platforms = ['wechat-drama', 'tiktok-drama'];
    for (const [index, platform] of platforms.entries()) {
      new Store({ name: platform + '-transfer-reports' }).set('checkpoint', {
        baseUrl, identity: { accountTaskId: index + 1, workerId: platform, attemptCount: 1 },
        report: { rpaStatus: 'SUCCESS', resultJson: { shareUrl: 'https://pan.baidu.com/s/1result?pwd=1234' } },
      });
    }
    globalThis.__transferSmoke = { reports: [], polls: [] };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (request, init) => {
      const url = new URL(typeof request === 'string' ? request : request.url ?? request);
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return originalFetch(request, init);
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
        const workspace = () =>
          page.evaluate((channel) => window.ipcRenderer.invoke(channel + ":workspace"), channel);
        const tiktok = channel.startsWith("tiktok");
        const deadline = Date.now() + 15000;
        let state = await workspace();
        while ((tiktok ? state.failed : state.completed) !== 1 && Date.now() < deadline) {
          assert.ok(!state.error, state.error);
          await new Promise((resolve) => setTimeout(resolve, 100));
          state = await workspace();
        }
        if (tiktok) await page.getByRole("button", { name: "打开 100% Folio 表格" }).waitFor();
        else await page.getByText("等待新任务", { exact: true }).waitFor();
        assert.equal(state.failed, channel.startsWith("tiktok") ? 1 : 0);
        assert.equal(state.completed, channel.startsWith("tiktok") ? 0 : 1);
        const stopped = await page.evaluate(
          (channel) => window.ipcRenderer.invoke(channel + ":pause"),
          channel,
        );
        assert.equal(stopped.running, false);
        assert.equal(stopped.stopping, false);
      }
      // Both checkboxes start independent readers; the completed failure in 100% stays untouched.
      await page.getByRole("checkbox", { name: "60%", exact: true }).check();
      await page.getByRole("button", { name: "开始", exact: true }).click();
      const bothDeadline = Date.now() + 15000;
      let both = await page.evaluate(() =>
        window.ipcRenderer.invoke("tiktok-drama:netdisk:workspace"),
      );
      while (both.modes["60"].failed !== 1 && Date.now() < bothDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        both = await page.evaluate(() =>
          window.ipcRenderer.invoke("tiktok-drama:netdisk:workspace"),
        );
      }
      assert.equal(both.modes["100"].running, true);
      assert.equal(both.modes["60"].running, true);
      assert.equal(both.modes["100"].failed, 0);
      assert.equal(both.modes["60"].failed, 1);
      await page.getByRole("button", { name: "打开 60% Folio 表格" }).waitFor();
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
      );
      await page.getByRole("button", { name: "停止", exact: true }).click();
      await page.getByRole("button", { name: "开始", exact: true }).waitFor();
      const snapshot = await app.evaluate(() => (globalThis as any).__transferSmoke);
      assert.deepEqual([...new Set(snapshot.polls)].sort(), ["wechat-drama"]);
      assert.deepEqual(
        snapshot.reports.map((report: any) => [
          report.workerId,
          report.accountTaskId,
          report.attemptCount,
          report.rpaStatus,
          report.resultJson.shareUrl,
        ]),
        [
          ["wechat-drama", 1, 1, "SUCCESS", "https://pan.baidu.com/s/1result?pwd=1234"],
          ["tiktok-drama", 2, 1, "SUCCESS", "https://pan.baidu.com/s/1result?pwd=1234"],
        ],
      );
      assert.deepEqual(errors, []);
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
