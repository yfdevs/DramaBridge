import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Browser } from "playwright";
import { confirmKuaishouBatchDialog } from "../../src/automation/batch-dialog.js";
import { selectMultipleByPlaceholder, selectSingleByLabelAt, selectYearByLabel } from "../../src/automation/form-controls.js";

let browser: Browser;
before(async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(
    new URL("../../../../.cache/playwright-browsers", import.meta.url),
  );
  const { chromium } = await import("playwright");
  browser = await chromium.launch({ headless: true, channel: "chromium" });
});
after(async () => { await browser?.close(); });

test("分类 and 情节 resolve 穿越 independently on both versions of the form", async () => {
  const page = await browser.newPage();
  try {
    for (const modern of [true, false]) {
      const category = modern ? "幻想" : "穿越";
      const plot = modern ? "奇想故事" : "穿越";
      const disaster = modern ? "应急救援" : "灾难流";
      const field = (placeholder: string, id: string) => `<div class="ks-select">
        <div class="select-trigger" aria-describedby="${id}" onclick="document.getElementById('${id}').hidden=false">
        <input class="ks-input__inner" placeholder="${placeholder}" readonly><input class="ks-select__input"></div></div>`;
      const menu = (id: string, labels: string[]) => `<div id="${id}" hidden>${labels.map(label =>
        `<button class="ks-select-dropdown__item" onclick="this.classList.toggle('selected')">${label}</button>`
      ).join("")}</div>`;
      await page.setContent(`<div class="dramaContent__wrapper"><div class="ks-select"></div>
        ${field("请选择短剧分类", "category")}${field("请选择短剧情节", "plot")}</div>
        ${menu("category", [category, "乡村"])}${menu("plot", [plot, disaster])}`);
      await selectMultipleByPlaceholder(page, "请选择短剧分类", ["穿越", "幻想", "乡村"]);
      await selectMultipleByPlaceholder(page, "请选择短剧情节", ["穿越", "应急救援"]);
      assert.deepEqual(await page.locator("#category .selected").allTextContents(), [category, "乡村"]);
      assert.deepEqual(await page.locator("#plot .selected").allTextContents(), [plot, disaster]);
      await assert.rejects(selectMultipleByPlaceholder(page, "请选择短剧情节", ["乡村"]), /field=请选择短剧情节/);
    }
  } finally { await page.close(); }
});

test("a second actor's delayed gender menu cannot be confused with the channel menu", async () => {
  const page = await browser.newPage();
  try {
    const field = (name: string, id: string, value: string) => `<div class="ks-form-item">
      <label class="ks-form-item__label">${name}</label><div class="ks-select">
      <div class="select-trigger" aria-describedby="${id}"><input class="ks-input__inner" readonly value="${value}"></div>
      </div></div>`;
    await page.setContent(field("短剧内容", "channel", "不限") + field("演员性别", "first", "男")
      + field("演员性别", "channel", "") + `<div id="channel" role="listbox">
        <span role="option">男频</span><span role="option">女频</span><span role="option">不限</span>
      </div><div id="second" role="listbox" hidden><span role="option">男</span><span role="option">女</span></div>
      <script>
        const actor = document.querySelectorAll(".select-trigger")[2];
        actor.onclick = () => setTimeout(() => {
          actor.setAttribute("aria-describedby", "second");
          second.hidden = false;
        }, 350);
        channel.onclick = () => document.body.dataset.wrongMenu = "true";
        second.onclick = e => setTimeout(() => {
          actor.querySelector("input").value = e.target.textContent;
          second.hidden = true;
        }, 250);
      </script>`);
    await selectSingleByLabelAt(page, "演员性别", "女", 1);
    assert.deepEqual(await page.locator("input").evaluateAll(inputs => inputs.map(input => input.value)), ["不限", "男", "女"]);
    assert.equal(await page.locator("body").getAttribute("data-wrong-menu"), null);
  } finally { await page.close(); }
});

test("batch confirmation waits for async closure without clicking the disappearing button twice", async () => {
  const page = await browser.newPage();
  try {
    for (const delay of [150, 700]) {
      await page.setContent(`<div role="dialog" aria-label="批量设置"><button onclick="window.clicks++; setTimeout(() => this.parentElement.style.display='none', ${delay})">确认</button></div>
        <script>window.clicks=0</script>`);
      const dialog = page.getByRole("dialog", { name: "批量设置" });
      await confirmKuaishouBatchDialog(page, dialog);
      assert.equal(await dialog.isVisible(), false);
      assert.equal(await page.evaluate(() => (window as any).clicks), 1);
    }
  } finally { await page.close(); }
});

test("a delayed price notice is handled while the batch request closes asynchronously", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<div role="dialog" aria-label="批量设置" id="batch"><button onclick="window.clicks++; setTimeout(() => notice.style.display='block', 300)">确认</button></div>
      <div role="dialog" id="notice" style="display:none"><button onclick="notice.style.display='none'; setTimeout(() => batch.style.display='none', 150)">我已确认</button></div>
      <script>window.clicks=0</script>`);
    await confirmKuaishouBatchDialog(page, page.getByRole("dialog", { name: "批量设置" }));
    assert.equal(await page.evaluate(() => (window as any).clicks), 1);
  } finally { await page.close(); }
});

test("only an actual price warning permits a second batch confirmation", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<div role="dialog" aria-label="批量设置" id="batch"><button onclick="window.clicks++; if(window.accepted) batch.style.display='none'; else notice.style.display='block'">确认</button></div>
      <div role="dialog" id="notice" style="display:none"><button onclick="window.accepted=true; notice.style.display='none'">我已确认</button></div>
      <script>window.clicks=0;window.accepted=false</script>`);
    await confirmKuaishouBatchDialog(page, page.getByRole("dialog", { name: "批量设置" }));
    assert.equal(await page.evaluate(() => (window as any).clicks), 2);
  } finally { await page.close(); }
});

test("a visible price notice is confirmed even when the batch panel has already closed", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<div role="dialog" aria-label="批量设置" id="batch"><button onclick="batch.style.display='none';notice.style.display='block'">确认</button></div>
      <div role="dialog" id="notice" style="display:none"><button onclick="notice.style.display='none';window.accepted=true">我已确认</button></div>
      <script>window.accepted=false</script>`);
    await confirmKuaishouBatchDialog(page, page.getByRole("dialog", { name: "批量设置" }));
    assert.equal(await page.evaluate(() => (window as any).accepted), true);
  } finally { await page.close(); }
});

test("year selection reopens a hidden panel and resolves a changed popper association", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<div class="ks-form-item"><label class="ks-form-item__label">制作年份</label>
      <input class="ks-input__inner" readonly aria-describedby="old-year" onclick="window.clicks++; if(window.clicks>1){this.setAttribute('aria-describedby','new-year');document.getElementById('new-year').style.display='block'}"></div>
      <div id="old-year" style="display:none"></div><div id="new-year" style="display:none"><table><tr><td onclick="document.querySelector('input').value='2026';document.getElementById('new-year').style.display='none'">2026</td></tr></table></div>
      <script>window.clicks=0</script>`);
    await selectYearByLabel(page, "制作年份", 2026);
    assert.equal(await page.locator("input").inputValue(), "2026");
    assert.equal(await page.evaluate(() => (window as any).clicks), 2);
    await selectYearByLabel(page, "制作年份", 2026);
    assert.equal(await page.evaluate(() => (window as any).clicks), 2);
  } finally { await page.close(); }
});
