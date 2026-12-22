import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { profileProcessPattern } from "../src/visibility.js";
import { launchPlatformBrowserContext, setBrowserVisibility, browserIsHidden } from "../src/index.js";

test("native window matching is restricted to the exact profile directory", () => {
  const directory = join(tmpdir(), "浏览器 it's [test]");
  const pattern = new RegExp(profileProcessPattern(directory), "i");
  assert.ok(pattern.test(`chrome.exe --user-data-dir="${directory}" --no-first-run`));
  assert.equal(pattern.test(`chrome.exe --user-data-dir="${directory}-other"`), false);
});

test("Windows hides and restores the same running browser without losing page or login state", { skip: process.platform !== "win32", timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "browser-visibility-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await launchPlatformBrowserContext(root, { headless: false, hidden: true, channel: "chromium" });
  try {
    const page = context.pages()[0]!;
    await context.route("https://visibility.test/**", route => route.fulfill({ contentType: "text/html", body: "<input id='field'><script>window.progress=1</script>" }));
    await page.goto("https://visibility.test/task");
    await page.locator("input").fill("unfinished upload");
    await context.addCookies([{ name: "login", value: "kept", url: "https://visibility.test" }]);
    assert.equal(browserIsHidden(context), true);
    const originalPages = context.pages();
    const shown = await setBrowserVisibility(context, root, true);
    assert.ok(shown.windows > 0);
    assert.equal(browserIsHidden(context), false);
    await setBrowserVisibility(context, root, false);
    await page.evaluate(() => { (window as unknown as { progress: number }).progress++; });
    await setBrowserVisibility(context, root, true);
    assert.deepEqual(context.pages(), originalPages);
    assert.equal(page.url(), "https://visibility.test/task");
    assert.equal(await page.locator("input").inputValue(), "unfinished upload");
    assert.equal(await page.evaluate(() => (window as unknown as { progress: number }).progress), 2);
    assert.equal((await context.cookies())[0]?.value, "kept");
  } finally { await context.close(); }
});
