import assert from "node:assert/strict";
import { test } from "node:test";
import { newKuaishouSummary } from "../../src/automation/new-basic-info.js";
import { selectNewKuaishouOption, selectNewKuaishouRadio } from "../../src/automation/new-form-controls.js";
import { fileURLToPath } from "node:url";

test("new-site summaries preserve complete leading sentences within the 200-character cap", () => {
  const first = "甲".repeat(120) + "。";
  const long = first + "乙".repeat(150) + "。";
  assert.equal(newKuaishouSummary(long), first);
  assert.equal(newKuaishouSummary("短简介"), "短简介");
  assert.equal(newKuaishouSummary("甲".repeat(250)).length, 200);
});

test("new-site selects use the outer Ant control and accept an automatically selected disabled declaration", async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL("../../../../.cache/playwright-browsers", import.meta.url));
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div class="ant-select"><div class="ant-select-selector" onclick="document.querySelector('.ant-select-dropdown').hidden=false"><span class="ant-select-selection-search"><input id="audienceGender"></span><span class="ant-select-selection-item"></span></div></div>
      <div class="ant-select"><div class="ant-select-selector"><input id="authorDeclaration" disabled><span class="ant-select-selection-item">含AI生成内容</span></div></div>
      <div class="ant-select-dropdown" hidden><div class="ant-select-item-option" onclick="document.querySelector('.ant-select-selection-item').textContent='男频';this.parentElement.hidden=true">男频</div></div>`);
    await selectNewKuaishouOption(page, "audienceGender", "男频");
    await selectNewKuaishouOption(page, "authorDeclaration", "含AI生成内容");
    await assert.rejects(selectNewKuaishouOption(page, "authorDeclaration", "无声明"), /SELECT_DISABLED/);
  } finally { await browser.close(); }
});

test("fixed new-site radios target the requested group and verify the checked value", async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL("../../../../.cache/playwright-browsers", import.meta.url));
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div id="hasSeriesCollection"><label><input type="radio" name="series" checked>是是</label><label><input type="radio" name="series">否否</label></div>
      <div id="hasFilingNo"><label><input type="radio" name="filing" checked>有备案号有备案号</label><label><input type="radio" name="filing">无备案号无备案号</label></div>
      <div id="unrelated"><label><input type="radio" checked>否否</label></div>`);
    await selectNewKuaishouRadio(page, "hasSeriesCollection", "否");
    await selectNewKuaishouRadio(page, "hasFilingNo", "无备案号");
    assert.equal(await page.locator('#hasSeriesCollection input').nth(1).isChecked(), true);
    assert.equal(await page.locator('#hasFilingNo input').nth(1).isChecked(), true);
    assert.equal(await page.locator('#unrelated input').isChecked(), true);
  } finally { await browser.close(); }
});
