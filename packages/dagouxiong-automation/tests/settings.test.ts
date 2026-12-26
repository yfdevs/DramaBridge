import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { ensureStudioKey } from "../src/settings.js";

test("studio sets the Ark key only on an unconfigured local workbench", async t => {
  const browser = await chromium.launch({ headless: true, ...(process.platform === "win32" ? { channel: "msedge" } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<html></html>" }));
  await page.goto("http://127.0.0.1:18090/workbench");
  const init = (settings: Record<string, unknown>, mode = "save") =>
    page.evaluate(({ settings, mode }) => {
      Object.assign(window, {
        liumeitiDesktop: {
          async getSettings() { return { ...settings }; },
          async saveSettings(next: Record<string, unknown>) {
            if (mode === "fail") throw new Error("IPC failed " + next.apiKey);
            if (mode === "save") settings = next;
            return next;
          },
        },
      });
    }, { settings, mode });
  const read = () => page.evaluate(() =>
    (window as Window & { liumeitiDesktop: { getSettings(): Promise<Record<string, unknown>> } }).liumeitiDesktop.getSettings());
  const forbidden = () => { throw new Error("should not read the global key"); };
  const models = { textModel: "vision", imageModel: "pictures", imageConcurrency: 3 };
  await init(models);
  await assert.rejects(ensureStudioKey(page, () => ""), /全局配置/);
  await ensureStudioKey(page, () => " dummy ");
  assert.deepEqual(await read(), { ...models, apiBase: "https://ark.cn-beijing.volces.com/api/v3", apiKey: "dummy" });
  await ensureStudioKey(page, forbidden);
  await init({ apiBase: "https://other.invalid", apiKey: "existing" });
  await ensureStudioKey(page, forbidden);
  assert.equal((await read()).apiKey, "existing");
  await init({ apiBase: "https://ark.cn-beijing.volces.com.invalid/api/v3" });
  await assert.rejects(ensureStudioKey(page, forbidden), /其他接口/);
  for (const mode of ["fail", "discard"]) {
    await init({}, mode);
    await assert.rejects(ensureStudioKey(page, () => "secret-fixture"), error => {
      assert.match(String(error), /API 设置/);
      assert.doesNotMatch(String(error), /secret-fixture/);
      return true;
    });
  }
  await page.goto("https://other.invalid/workbench");
  await init({});
  await assert.rejects(ensureStudioKey(page, forbidden), /无法确认/);
});
