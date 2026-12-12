import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import { chromium, type BrowserContext, type Page } from "playwright";
import { startWechatMiniProgramDirectUploadRuntime } from "../../src/app/direct-upload-runtime.js";

const root = path.resolve(import.meta.dirname, "../../../..");
const browsers = path.join(root, ".cache/playwright-browsers");
const version = (await readdir(browsers)).filter(n => /^chromium-\d+$/.test(n)).sort((a,b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))[0]!;
const executablePath = path.join(browsers, version, "chrome-win64/chrome.exe");
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
async function until(check: () => boolean) {
  for (let i=0; i<1000; i++) { if (check()) return; await new Promise(r => setTimeout(r, 10)); }
  assert.fail("operation did not reach expected state");
}

async function fixture(upload: (page: Page, input: { uploadBaseName: string }) => Promise<void>, settle = async (_ms: number) => {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "wechat-multi-upload-"));
  let account = "A";
  let context!: BrowserContext;
  const switches: string[] = [];
  const interrupted: Array<{reason: string; id?: string}> = [];
  const runtime = startWechatMiniProgramDirectUploadRuntime({ userDataDir: directory, settings: {},
    onTaskInterrupted: (reason, id) => interrupted.push({reason,id}),
  }, {
    launch: async () => {
      context = await chromium.launchPersistentContext(directory, { executablePath, headless: true });
      await context.route("https://mp.weixin.qq.com/**", async route => {
        const url = new URL(route.request().url());
        if (url.pathname === "/switch") {
          account = url.searchParams.get("id")!; switches.push(account);
          return route.fulfill({ json: { ok: true } });
        }
        if (!url.searchParams.has("token")) return route.fulfill({ contentType: "text/html", body: `<script>location.replace('/home?token=${account}')</script>` });
        const current = url.searchParams.get("token");
        return route.fulfill({ contentType: "text/html", body: `
          <meta charset="utf-8">
          <a href="/home?token=${current}">首页</a>
          <div class="account_info"><div class="menu_box_other_item"><div class="menu_box_other_item_info">程序${current}</div></div>
          <div class="menu_box_account_info_item" title="切换账号" onclick="document.querySelector('.switch_account_dialog').style.display='block'">切换账号</div></div>
          <div class="switch_account_dialog" style="display:none"><div class="switch_account_panel_header"><img alt="关闭" style="width:20px;height:20px" onclick="document.querySelector('.switch_account_dialog').style.display='none'"></div>
          ${["A","B"].map(id => `<div class="account_item" onclick="fetch('/switch?id=${id}').then(()=>location.href='/home?token=${id}')"><span class="account_name">程序${id}</span><span class="account_email">${id}</span>${id===current?'<span class="current_login">当前登录</span>':''}</div>`).join("")}</div>` });
      });
      return context;
    }, upload, settle,
  });
  const input = (id: string, miniProgramId = "A", signal?: AbortSignal) => ({ taskId: id, miniProgramId, resourceName: id, dramaName: id, episodeCount: 1, episodeVideos: [], signal });
  return {runtime, input, switches, interrupted, context: () => context,
    dispose: async () => { await runtime.stop(); await rm(directory, { recursive: true, force: true }); } };
}

test("discovers accounts, uses two distinct task tabs, and holds the account until both uploads and settle buffers finish", {timeout:30000}, async () => {
  const uploads = new Map<string, ReturnType<typeof deferred>>();
  const settles: Array<ReturnType<typeof deferred>> = [];
  const pages: Page[] = [];
  const f = await fixture(async (page, input) => { pages.push(page); const gate = deferred(); uploads.set(input.uploadBaseName, gate); await gate.promise; }, async ms => {
    assert.equal(ms, 10000); const gate = deferred(); settles.push(gate); await gate.promise;
  });
  try {
    assert.deepEqual((await f.runtime.refreshAccounts()).map(a => [a.id,a.current]), [["A",true],["B",false]]);
    const first = f.runtime.upload(f.input("first"));
    const second = f.runtime.upload(f.input("second"));
    await until(() => uploads.size === 2);
    assert.notEqual(pages[0], pages[1]);
    await assert.rejects(f.runtime.selectAccount("B"), /不能切换/);
    await assert.rejects(f.runtime.upload(f.input("third")), /最多同时上传两个/);
    await assert.rejects(f.runtime.upload(f.input("first")), /最多同时上传两个/);
    uploads.get("first")!.resolve(); await until(() => settles.length === 1);
    await assert.rejects(f.runtime.selectAccount("B"), /不能切换/);
    settles[0].resolve(); await first;
    await assert.rejects(f.runtime.upload(f.input("second")), /最多同时上传两个/);
    await assert.rejects(f.runtime.upload(f.input("other-account", "B")), /不能切换/);
    await assert.rejects(f.runtime.selectAccount("B"), /不能切换/);
    uploads.get("second")!.resolve(); await until(() => settles.length === 2);
    settles[1].resolve(); await second;
    await f.runtime.selectAccount("B");
    assert.deepEqual(f.switches, ["B"]);
    assert.equal(f.runtime.getStatus().currentAccountId, "B");
    assert.ok(pages.every(page => page.isClosed()));
    assert.deepEqual(f.interrupted, []);
  } finally { for (const gate of uploads.values()) gate.resolve(); for (const gate of settles) gate.resolve(); await f.dispose(); }
});

test("closing one task tab interrupts only its task and leaves its sibling upload owned", {timeout:30000}, async () => {
  const pages = new Map<string, Page>();
  const gates = new Map<string, ReturnType<typeof deferred>>();
  const f = await fixture(async (page, input) => { pages.set(input.uploadBaseName, page); const gate = deferred(); gates.set(input.uploadBaseName, gate); await gate.promise; if(page.isClosed()) throw new Error("page closed"); });
  try {
    const first = f.runtime.upload(f.input("first")).catch(error => error);
    const second = f.runtime.upload(f.input("second"));
    await until(() => pages.size === 2);
    await pages.get("first")!.close();
    assert.equal(f.interrupted[0]?.id, "first");
    gates.get("first")!.resolve(); assert.match(String(await first), /page closed/);
    await assert.rejects(f.runtime.selectAccount("B"), /不能切换/);
    gates.get("second")!.resolve(); await second;
    assert.deepEqual(f.interrupted.map(x=>x.id), ["first"]);
  } finally { for(const gate of gates.values()) gate.resolve(); await f.dispose(); }
});

test("retains a failed task page and never reuses it as the account control page", {timeout:30000}, async () => {
  let failedPage: Page | undefined;
  const f = await fixture(async page => { failedPage = page; throw new Error("upload failed"); });
  try {
    await assert.rejects(f.runtime.upload(f.input("failed")), /upload failed/);
    assert.ok(failedPage && !failedPage.isClosed());
    const failedUrl = failedPage.url();
    const control = f.context().pages().find(page => page !== failedPage)!;
    await control.close();
    await f.runtime.selectAccount("B");
    assert.equal(failedPage.url(), failedUrl);
    assert.equal(failedPage.isClosed(), false);
    assert.equal(f.runtime.getStatus().currentAccountId, "B");
    assert.deepEqual(f.interrupted, []);
  } finally { await f.dispose(); }
});
