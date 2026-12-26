import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import { launchPlatformBrowserContext, saveAccountCredentials, saveInstanceCredentials } from "../src/index.js";
import { recoverProfileLogin, closeAccountLogins, openInstanceProfile, openLoginProfile, renameAccountLogin } from "../src/profiles.js";

process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL("../../../.cache/playwright-browsers", import.meta.url));
const origin = "https://accounts.example.test";
const title = "00123-A - 星河 '测试' <剧场>";
const url = origin + "/login";

async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "dramabridge-account-"));
  const contexts: BrowserContext[] = [];
  const { chromium } = await import("playwright");
  const launch = async (dir: string) => {
    const browser = await chromium.launchPersistentContext(dir, { channel: "chromium", headless: true, offline: true });
    contexts.push(browser);
    await browser.route("**/*", route => route.fulfill({
      contentType: "text/html; charset=utf-8", body: "<title>平台标题</title><body><a href='/signed'>登录</a></body>",
    }));
    return browser;
  };
  const target = (account: string) => ({
    accountKey: account, title, url, userDataDir: path.join(root, account, "chromium-profile"),
    credentialStatePath: path.join(root, account, "storage-state.json"),
  });
  t.after(async () => {
    await closeAccountLogins();
    await Promise.all(contexts.map(context => context.close()));
    assert.equal(path.dirname(root), path.resolve(tmpdir()));
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  return { launch, target, contexts };
}

async function expectTitle(page: Page, expectedTitle = title) {
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(expected => document.head.querySelector("title")?.textContent === expected, expectedTitle, { timeout: 3000 });
  assert.equal(await page.title(), expectedTitle);
}

async function waitForSession(file: string, expected: string | undefined) {
  for (let i = 0; i < 60; i++) {
    const json = await readFile(file, "utf8").catch(() => "");
    if (json) {
      const cookies = JSON.parse(json).cookies as { name: string; value: string }[];
      if (cookies.find(item => item.name === "session")?.value === expected) return;
    }
    await delay(30);
  }
  assert.fail("login snapshot was not updated after an in-page request");
}

test("one login tab survives navigation, renaming and popup login without touching instance tabs", async t => {
  const { launch, target, contexts } = await setup(t);
  const login = target("A");
  const dir = login.userDataDir;
  const context = await openInstanceProfile(dir, false, login.credentialStatePath, () => launch(dir));
  const original = context.pages()[0]!;
  await original.goto(origin + "/task");
  await context.addInitScript(() => {
    // An instance may already keep its own title on all tabs.
    document.addEventListener("DOMContentLoaded", () => {
      new MutationObserver(() => {
        if (document.title !== "任务") document.title = "任务";
      }).observe(document.head, { subtree: true, childList: true });
      document.title = "任务";
    });
  });
  const open = () => openLoginProfile(login, () => launch(dir));
  await Promise.all([open(), open(), open()]);
  assert.equal(contexts.length, 1);
  assert.equal(context.pages().length, 2);
  const page = context.pages()[1]!;
  await expectTitle(page);
  await page.getByRole("link").click();
  await page.waitForURL(origin + "/signed");
  await expectTitle(page);
  await page.evaluate(() => {
    document.title = "平台标题";
    document.querySelector("title")!.outerHTML = "<title>第三方标题</title>";
  });
  await expectTitle(page);
  const popup = page.waitForEvent("popup");
  await page.evaluate(() => window.open("/oauth") && true);
  const auth = await popup;
  await expectTitle(auth);
  const changed = "00123-A - 新名字 <测试>";
  renameAccountLogin("A", "00123-A - 中间名称");
  renameAccountLogin("A", changed);
  await expectTitle(page, changed);
  await expectTitle(auth, changed);
  await page.reload();
  await expectTitle(page, changed);
  await assert.rejects(openLoginProfile({ ...login, accountKey: "other", title: changed }, () => launch(dir)), /其他账号/);
  await auth.close();
  await open();
  await expectTitle(page);
  assert.equal(page.url(), origin + "/signed");
  assert.equal(original.url(), origin + "/task");
  assert.equal(await original.title(), "平台标题");
  await closeAccountLogins();
  assert.deepEqual(context.pages(), [original]);
  assert.equal(context.browser()?.isConnected(), true);
});

test("login first, then instance, then login again retain updated state without crossing IDs", async t => {
  const { launch, target, contexts } = await setup(t);
  const login = target("A");
  const { userDataDir, credentialStatePath } = login;
  const open = () => openLoginProfile(login, () => launch(userDataDir));
  await open();
  const first = contexts[0]!;
  const page = first.pages()[0]!;
  await expectTitle(page);
  await first.addCookies([{ name: "session", value: "one", url, httpOnly: true }]);
  await page.evaluate(() => localStorage.setItem("synthetic", "one"));
  const instance = await launchPlatformBrowserContext(userDataDir, {
    headless: true, credentialStatePath, offline: true,
  });
  contexts.push(instance);
  assert.equal(first.browser()?.isConnected(), false);
  assert.equal((await instance.cookies(url))[0]?.value, "one");
  await instance.route("**/*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: "<title>实例</title>" }));
  const task = instance.pages()[0]!;
  await task.goto(origin + "/task");
  assert.equal(await task.evaluate(() => localStorage.getItem("synthetic")), "one");
  assert.equal(await task.title(), "实例");
  await assert.rejects(open(), /后台运行/);
  await instance.addCookies([{ name: "session", value: "two", url, httpOnly: true }]);
  await task.evaluate(() => localStorage.setItem("synthetic", "two"));
  await saveAccountCredentials(instance, credentialStatePath);
  await instance.close();
  await open();
  const reopened = contexts.at(-1)!;
  await expectTitle(reopened.pages()[0]!);
  assert.equal((await reopened.cookies(url))[0]?.value, "two");
  assert.equal(await reopened.pages()[0]!.evaluate(() => localStorage.getItem("synthetic")), "two");
  const other = target("B");
  await openLoginProfile(other, () => launch(other.userDataDir));
  assert.deepEqual(await contexts.at(-1)!.cookies(url), []);
  await closeAccountLogins();
  assert.equal(JSON.parse(await readFile(credentialStatePath, "utf8")).cookies[0].value, "two");
});

test("a failed launch releases the profile lock so login can be retried", async t => {
  const { launch, target, contexts } = await setup(t);
  const login = target("A");
  await assert.rejects(openLoginProfile(login, async () => { throw new Error("cannot launch"); }), /cannot launch/);
  await openLoginProfile(login, () => launch(login.userDataDir));
  await expectTitle(contexts[0]!.pages()[0]!);
});

test("manual and instance checkpoints serialize on one file without blocking a different account", async t => {
  const { target } = await setup(t);
  const first = target("A").credentialStatePath;
  const second = target("B").credentialStatePath;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const cookie = { name: "session", domain: "accounts.example.test", path: "/", expires: -1,
    httpOnly: true, secure: true, sameSite: "Lax" };
  const context = {
    storageState: async () => {
      await gate;
      return { cookies: [{ ...cookie, value: "instance" }], origins: [] };
    },
    pages: () => [],
    cookies: async () => [{ ...cookie, value: "latest" }],
  } as unknown as BrowserContext;
  const instance = saveInstanceCredentials(context, first);
  const manual = saveAccountCredentials(context, first);
  try {
    await saveAccountCredentials(context, second);
    await assert.rejects(readFile(first, "utf8"), { code: "ENOENT" });
    assert.equal(JSON.parse(await readFile(second, "utf8")).cookies[0].value, "latest");
  } finally {
    resume();
    await Promise.all([instance, manual]);
  }
  assert.equal(JSON.parse(await readFile(first, "utf8")).cookies[0].value, "latest");
});

test("in-page sign-in and sign-out survive a user closing the browser without an app shutdown", async t => {
  const { launch, target, contexts } = await setup(t);
  const login = target("A");
  const open = async () => {
    await openLoginProfile(login, () => launch(login.userDataDir));
    const context = contexts.at(-1)!;
    const page = context.pages()[0]!;
    await expectTitle(page);
    return { context, page };
  };
  const first = await open();
  await first.context.addCookies([{ name: "session", value: "one", url, httpOnly: true }]);
  await first.page.evaluate(async () => {
    localStorage.setItem("demo", "one");
    await fetch("/login-complete");
  });
  await waitForSession(login.credentialStatePath, "one");
  await first.context.close();
  const second = await open();
  assert.equal((await second.context.cookies(url))[0]?.value, "one");
  assert.equal(await second.page.evaluate(() => localStorage.getItem("demo")), "one");
  await second.context.clearCookies();
  await second.page.evaluate(async () => {
    localStorage.removeItem("demo");
    await fetch("/sign-out");
  });
  await second.page.reload();
  assert.equal(await second.page.evaluate(() => localStorage.getItem("demo")), null);
  await waitForSession(login.credentialStatePath, undefined);
  await second.context.close();
  const third = await open();
  assert.deepEqual(await third.context.cookies(url), []);
  assert.equal(await third.page.evaluate(() => localStorage.getItem("demo")), null);
});

test("a snapshot-only profile is migrated once and a later native login wins", async t => {
  const { launch, target, contexts } = await setup(t);
  const login = target("legacy");
  const file = login.credentialStatePath;
  const saved = JSON.stringify({
    cookies: [{ name: "session", value: "old", domain: "accounts.example.test", path: "/",
      expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }],
    origins: [{ origin, localStorage: [{ name: "marker", value: "old" }] }],
  });
  await mkdir(path.dirname(file));
  await writeFile(file, saved);
  const open = () => openLoginProfile(login, () => launch(login.userDataDir));
  await open();
  const context = contexts[0]!;
  const page = context.pages()[0]!;
  await expectTitle(page);
  assert.equal((await context.cookies(url))[0]?.value, "old");
  assert.equal(await page.evaluate(() => localStorage.getItem("marker")), "old");
  await page.evaluate(() => localStorage.setItem("marker", "new"));
  await context.addCookies([{ name: "session", value: "new", url, httpOnly: true, expires: Date.now() / 1000 + 3600 }]);
  await closeAccountLogins();
  await writeFile(file, saved);
  await open();
  const newer = contexts[1]!;
  await expectTitle(newer.pages()[0]!);
  assert.equal((await newer.cookies(url))[0]?.value, "new");
  assert.equal(await newer.pages()[0]!.evaluate(() => localStorage.getItem("marker")), "new");
});

test("restart recovers a missing collection snapshot only from the same idle persistent profile", async t => {
  const { target, launch } = await setup(t);
  const { userDataDir, credentialStatePath } = target("restore");
  const recover = () => recoverProfileLogin(userDataDir, credentialStatePath, () => launch(userDataDir));
  assert.equal(await recover(), false);
  const context = await openInstanceProfile(userDataDir, true, undefined, () => launch(userDataDir));
  await context.addCookies([{ name: "session", value: "example", domain: "accounts.example.test", path: "/pcui/",
    expires: Math.floor(Date.now() / 1000) + 3600 }]);
  assert.equal(await recover(), false);
  await context.close();
  assert.equal(await recover(), true);
  const state = JSON.parse(await readFile(credentialStatePath, "utf8"));
  assert.equal(state.cookies[0].path, "/pcui/");
  assert.equal(state.cookies[0].value, "example");
});
