import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  accountBrowserPages,
  closeAccountLogins,
  openAccountLogin,
} from "@dramabridge/browser-window";
import { acquirePinduoduoAccountBrowser } from "../src/app/browser-session.js";
import { pinduoduoBrowserLaunchOptions } from "../src/shared/browser-options.js";

test("PDD defaults to Chrome and preserves custom browser settings", () => {
  const defaults = pinduoduoBrowserLaunchOptions({ executablePath: "  " });
  assert.equal(defaults.channel, "chrome");
  const custom = pinduoduoBrowserLaunchOptions({
    executablePath: " custom.exe ",
    headless: true,
    slowMo: 10,
  });
  assert.equal(custom.executablePath, "custom.exe");
  assert.equal(custom.channel, undefined);
  assert.equal(custom.headless, true);
  assert.equal(custom.slowMo, 10);
});

const chrome = [
  process.env.LOCALAPPDATA,
  process.env.PROGRAMFILES,
  process.env["PROGRAMFILES(X86)"],
]
  .flatMap((base) => (base ? [join(base, "Google", "Chrome", "Application", "chrome.exe")] : []))
  .find((file) => existsSync(file));

test(
  "PDD interactive login and automation share Chrome settings and the same account profile",
  { skip: !chrome },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pdd-login-"));
    const server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<body>" + req.headers["accept-language"] + "</body>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
      server.close();
      await closeAccountLogins();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = "http://127.0.0.1:" + address.port;
    const userDataDir = join(root, "profile");
    const credentialStatePath = join(root, "storage-state.json");
    const browser = { executablePath: chrome, headless: false };
    await openAccountLogin({
      accountKey: "test",
      title: "测试登录",
      url,
      userDataDir,
      credentialStatePath,
      browser: pinduoduoBrowserLaunchOptions(browser),
    });
    const login = accountBrowserPages(userDataDir, "test")?.[0];
    assert.ok(login);
    await login.waitForLoadState("domcontentloaded");
    await login.evaluate(() => localStorage.setItem("example", "saved"));
    const readSettings = () => ({
      language: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      header: document.body.innerText,
      state: localStorage.getItem("example"),
    });
    const expected = await login.evaluate(readSettings);
    assert.equal(expected.language, "zh-CN");
    assert.equal(expected.timezone, "Asia/Shanghai");
    assert.match(expected.header, /^zh-CN/);
    const task = await acquirePinduoduoAccountBrowser(userDataDir, {
      config: { browser },
      credentialStatePath,
    }, 60_000);
    try {
      assert.equal(task.context, login.context());
      assert.equal(login.isClosed(), false);
      const page = await task.context.newPage();
      await page.goto(url);
      assert.deepEqual(await page.evaluate(readSettings), expected);
    } finally {
      await task.release();
    }
    const next = await acquirePinduoduoAccountBrowser(userDataDir, { config: { browser }, credentialStatePath }, 100);
    assert.equal(next.context, task.context);
    await login.close();
    const closed = once(next.context, "close");
    await next.release();
    await closed;
  },
);
