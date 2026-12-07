import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureNewKuaishouEpisodeSlots } from "../../src/automation/new-episodes.js";

test("creates 32 verified slots despite a non-working quantity field and resumes without duplicates", async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL("../../../../.cache/playwright-browsers", import.meta.url));
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    const page = await browser.newPage();
    await page.setContent(`<button role="tab">正片</button><input type="number" onblur="this.value=''">
      <button id="add">上传新剧集</button><div id="slots"></div><script>
      document.querySelector('#add').onclick=()=>setTimeout(()=>{const input=document.createElement('input');input.placeholder='请输入本集标题';document.querySelector('#slots').append(input)},30);
      </script>`);
    await ensureNewKuaishouEpisodeSlots(page, 32);
    assert.equal(await page.locator('#slots input').count(), 32);
    await page.locator('#slots input').first().fill("保留标题");
    await ensureNewKuaishouEpisodeSlots(page, 32);
    assert.equal(await page.locator('#slots input').count(), 32);
    assert.equal(await page.locator('#slots input').first().inputValue(), "保留标题");
    await ensureNewKuaishouEpisodeSlots(page, 34);
    assert.equal(await page.locator('#slots input').count(), 34);
    await assert.rejects(ensureNewKuaishouEpisodeSlots(page, 32), /COUNT_EXCEEDED/);
    assert.equal(await page.locator('#slots input').count(), 34);
  } finally { await browser.close(); }
});
