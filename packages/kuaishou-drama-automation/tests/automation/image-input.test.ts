import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { describeKuaishouImageInput, setKuaishouImageInput } from "../../src/automation/upload/image-input.js";

test("reopens a cancelled crop when retrying the identical image", async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(
    new URL("../../../../.cache/playwright-browsers", import.meta.url),
  );
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div class="ks-form-item"><label class="ks-form-item__label">短剧封面</label><input type="file"></div><dialog aria-label="图片剪裁">crop</dialog><script>
      document.querySelector('input').addEventListener('change', event => {
        if (event.target.files.length) document.querySelector('dialog').showModal();
      });
    </script>`);
    const input = page.locator("input");
    const file = fileURLToPath(new URL("../../../../src/assets/platform-icons/kuaishou-drama.png", import.meta.url));
    await input.setInputFiles(file);
    assert.equal(await page.locator("dialog").isVisible(), true);
    await page.locator("dialog").evaluate((element) => (element as HTMLDialogElement).close());
    await input.setInputFiles(file);
    assert.equal(await page.locator("dialog").isVisible(), false, "unchanged file selection suppresses change");
    await setKuaishouImageInput(input, file);
    assert.equal(await page.locator("dialog").isVisible(), true);
    const state = await describeKuaishouImageInput(page, "短剧封面");
    assert.equal(state.inputFound, true);
    assert.equal(state.file?.type, "image/png");
    assert.equal(state.readable, "readable");
    assert.deepEqual(state.dialogs, ["图片剪裁"]);
    const missing = await describeKuaishouImageInput(page, "不存在");
    assert.equal(missing.inputFound, false);
    assert.equal(missing.readable, "no file selected");
  } finally {
    await browser.close();
  }
});
