// oxlint-disable typescript/no-floating-promises
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const workspaceRoot = path.resolve(import.meta.dirname, "../../../../");
process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(workspaceRoot, ".cache/playwright-browsers");

const [
  { chromium },
  { fillIqiyiBasicFields, fillIqiyiContentText, fillIqiyiNoCompanyFields, fillIqiyiPaymentFields,
    navigateToIqiyiCreateForm, submitIqiyiProject },
  { iqiyiDramaTaskPayloadSchema },
  { createIqiyiComicDramaTaskFixture, createIqiyiDramaTaskFixture },
] = await Promise.all([
  import("playwright"),
  import("../../src/automation/publish-runner.js"),
  import("../../src/shared/types.js"),
  import("../fixtures/task-fixture.js"),
]);

const browserCacheDir = path.join(workspaceRoot, ".cache/playwright-browsers");
const cachedChromiumDirectory = (await readdir(browserCacheDir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
  .sort((left, right) => Number(right.name.split("-")[1]) - Number(left.name.split("-")[1]))[0];
assert.ok(cachedChromiumDirectory, "未找到仓库共享的 Chromium 测试浏览器");
const cachedChromiumExecutable = path.join(
  browserCacheDir,
  cachedChromiumDirectory.name,
  "chrome-win64/chrome.exe",
);

const basicFormHtml = `
  <div class="mp-form-item"><label>成片状态</label><label role="radio"><input type="radio">成片</label></div>
  <div class="mp-form-item"><label>上线类型</label><label role="radio"><input type="radio">全集</label></div>
  <div class="mp-form-item"><label>制作声明</label><label role="radio"><input type="radio">含AI生成内容</label></div>
  <li class="creator-form-item clazz-isNadouProIp">
    <div class="mp-form-item is-required">
      <label for="isNadouProIp" class="mp-form-item__label"><span>*</span>是否纳逗Pro专区IP</label>
      <div role="radiogroup">
        <label role="radio"><input name="ip" type="radio" value="1"><span>是</span></label>
        <label role="radio"><input name="ip" type="radio" value="0"><span>否</span></label>
      </div>
    </div>
  </li>
  <div class="mp-form-item is-required"><label class="mp-form-item__label" for="cost">制作成本</label><input></div>
  <div class="mp-form-item is-required"><label class="mp-form-item__label" for="onlineTime">定时上线</label><input id="onlineTime"></div>
  <div class="mp-form-item is-required"><label class="mp-form-item__label" for="publishDate">发行日期</label><input id="publishDate"></div>
`;

test("both creation forms declare ordinary IPs and preserve any explicit selection", async () => {
  const browser = await chromium.launch({ headless: true, executablePath: cachedChromiumExecutable });
  try {
    const page = await browser.newPage();
    const now = new Date(2026, 11, 31, 13, 22, 9);
    for (const task of [createIqiyiComicDramaTaskFixture(), createIqiyiDramaTaskFixture()]) {
      await page.setContent(basicFormHtml);
      await fillIqiyiBasicFields(page, {}, task.playlet, now);
      assert.equal(await page.locator("input[name=ip]:checked").inputValue(), "0");
      assert.equal(await page.locator("#onlineTime").inputValue(), "2027-01-01 13:22:09");
      assert.equal(await page.locator("#publishDate").inputValue(), "20261231");
      await page.locator("input[value='1']").check();
      await fillIqiyiBasicFields(page, {}, task.playlet, now);
      assert.equal(await page.locator("input[name=ip]:checked").inputValue(), "1");
    }
    await page.setContent(basicFormHtml + `
      <div class="mp-form-item is-required"><label class="mp-form-item__label" for="contactPhone">*联系电话</label><input></div>
      <script>document.querySelector("#publishDate").onblur = e => e.target.value = "";</script>
    `);
    await assert.rejects(fillIqiyiBasicFields(page, {}, createIqiyiComicDramaTaskFixture().playlet, now),
      /发行日期：不可为空；联系电话：不可为空/u);
  } finally {
    await browser.close();
  }
});

test("waits for stale release date validation without ignoring persistent or replacement errors", async () => {
  const browser = await chromium.launch({ headless: true, executablePath: cachedChromiumExecutable });
  try {
    const page = await browser.newPage();
    const now = new Date(2026, 11, 25, 13, 22, 9);
    const fill = () => fillIqiyiBasicFields(page, {}, createIqiyiDramaTaskFixture().playlet, now);
    for (const mode of ["clear", "replace", "persist"]) {
      await page.setContent(basicFormHtml + `
        <script>
          document.querySelector("#onlineTime").onchange = () => {
            const input = document.querySelector("#publishDate");
            const warning = document.createElement("div");
            warning.className = "mp-form-item__error";
            warning.textContent = "不可为空";
            input.after(warning);
            input.onblur = () => setTimeout(() => {
              if ("${mode}" === "clear") warning.remove();
              if ("${mode}" === "replace") warning.textContent = "请检查发行日期";
            }, 400);
          };
        </script>
      `);
      if (mode === "clear") {
        await fill();
        assert.equal(await page.locator("#publishDate").inputValue(), "20261225");
        assert.equal(await page.locator(".mp-form-item__error").count(), 0);
      } else {
        await assert.rejects(fill(), mode === "replace" ? /发行日期：请检查发行日期/u : /发行日期：不可为空/u);
      }
    }
  } finally {
    await browser.close();
  }
});

test("normalizes U+3007 only in the synopsis and stops for a duplicate title", async () => {
  const browser = await chromium.launch({ headless: true, executablePath: cachedChromiumExecutable });
  try {
    const page = await browser.newPage();
    const payload = createIqiyiComicDramaTaskFixture().playlet;
    payload.title = "二〇〇一";
    payload.summary = "二〇〇一年，" + payload.summary;
    await page.setContent(`
      <div class="mp-form-item"><label class="mp-form-item__label">标题</label><input id="title"></div>
      <div class="mp-form-item"><label>一句话推荐</label><input></div>
      <div class="mp-form-item"><label>简介</label><textarea></textarea></div>
    `);
    await fillIqiyiContentText(page, {}, payload, "回到故乡");
    assert.equal(await page.locator("#title").inputValue(), payload.title);
    assert.equal(await page.locator("textarea").inputValue(), payload.summary.replace("〇〇", "零零"));
    assert.ok(payload.summary.includes("〇〇"));
    await page.locator("#title").evaluate((e) => e.insertAdjacentHTML("afterend",
      '<div class="mp-form-item__error">该名称已存在，请重新填写</div>'));
    await assert.rejects(fillIqiyiContentText(page, {}, payload, "回到故乡"), /标题：该名称已存在/u);
  } finally {
    await browser.close();
  }
});

test("a navigation timeout retries once only before filling the form", async () => {
  let calls = 0;
  const page = {
    goto() {
      calls++;
      throw Object.assign(new Error("Timeout"), { name: "TimeoutError" });
    },
    isClosed: () => false,
    url: () => "about:blank",
  } as unknown as import("playwright").Page;
  await assert.rejects(navigateToIqiyiCreateForm(page, "https://creator.iqiyi.com/comicPlay/project/create", {}), /Timeout/);
  assert.equal(calls, 2);
});

test("requires real project acceptance, ignores draft success and keeps the page open for ten seconds", {
  timeout: 45_000,
}, async () => {
  const browser = await chromium.launch({ headless: true, executablePath: cachedChromiumExecutable });
  try {
    await Promise.all(["accepted", "rejected", "invalid", "draft", "redirect"].map(async (scenario) => {
      const page = await browser.newPage();
      let submits = 0;
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/comicPlay/project/create") {
          return route.fulfill({ contentType: "text/html; charset=utf-8", body: `
            <button onclick="send()">提交项目</button><script>
              async function send() {
                await fetch('/mp/comic-play/api/1.0/project/draft', { method: 'POST' });
                if ('${scenario}' === 'invalid') {
                  document.body.insertAdjacentHTML('beforeend','<div class="mp-form-item"><label for="ip">是否纳逗Pro专区IP</label><div class="mp-form-item__error">不可为空</div></div>');
                } else if ('${scenario}' === 'redirect') {
                  history.pushState({}, '', '/manage/comicPlay/album');
                } else if ('${scenario}' !== 'draft') {
                  await fetch('/mp/comic-play/api/1.0/project/submit?t=1', { method:'POST' });
                }
              }
            </script>` });
        }
        if (url.pathname.endsWith("/submit")) {
          submits++;
          return route.fulfill({ json: scenario === "accepted" ? { code: 0 } : { code: 42, msg: "平台拒绝" } });
        }
        return route.fulfill({ json: { code: 0 } });
      });
      await page.goto("https://creator.iqiyi.com/comicPlay/project/create");
      const start = Date.now();
      const result = submitIqiyiProject(page, {}, "comic-drama");
      if (scenario === "rejected") await assert.rejects(result, /IQIYI_DRAMA_SUBMIT_FAILED: 平台拒绝/u);
      else if (scenario === "invalid") await assert.rejects(result, /是否纳逗Pro专区IP：不可为空/u);
      else if (scenario === "draft") await assert.rejects(result, /SUBMIT_RESULT_UNCONFIRMED/);
      else await result;
      assert.ok(Date.now() - start >= 10_000);
      assert.equal(submits, ["accepted", "rejected"].includes(scenario) ? 1 : 0);
    }));
  } finally {
    await browser.close();
  }
});

const paymentFormHtml = `
  <div class="mp-form-item">
    <label class="mp-form-item__label">付费状态</label>
    <div class="mp-form-item__content">
      <label role="radio" aria-checked="true"><input name="payment" type="radio" value="付费" checked><span>付费</span></label>
      <label role="radio" aria-checked="false"><input name="payment" type="radio" value="免费"><span>免费</span></label>
    </div>
  </div>
  <div id="paid-fields">
    <div class="mp-form-item">
      <label class="mp-form-item__label">是否可转免</label>
      <div class="mp-form-item__content">
        <label role="radio" aria-checked="false"><input name="convertible" type="radio" value="是"><span>是</span></label>
        <label role="radio" aria-checked="false"><input name="convertible" type="radio" value="否"><span>否</span></label>
      </div>
    </div>
    <div class="mp-form-item">
      <label class="mp-form-item__label">开始付费集</label>
      <div class="mp-form-item__content"><input id="paid-start" type="text"></div>
    </div>
  </div>
  <script>
    const syncRadios = (name) => {
      document.querySelectorAll('input[name="' + name + '"]').forEach((input) => {
        input.closest('[role="radio"]').setAttribute('aria-checked', String(input.checked));
      });
    };
    document.querySelectorAll('input[type="radio"]').forEach((input) => {
      input.addEventListener('change', () => {
        syncRadios(input.name);
        if (input.name === 'payment') {
          document.querySelector('#paid-fields').style.display =
            document.querySelector('input[name="payment"]:checked').value === '付费' ? 'block' : 'none';
        }
      });
    });
  </script>
`;

function qualificationFormHtml(includeCoPresenter: boolean) {
  return `
    <div class="mp-form-item">
      <label class="mp-form-item__label">制作方</label>
      <div class="mp-form-item__content">
        <label role="radio" aria-checked="true"><input name="producer" type="radio" value="有制作方" checked><span>有制作方</span></label>
        <label role="radio" aria-checked="false"><input name="producer" type="radio" value="无制作方"><span>无制作方</span></label>
      </div>
    </div>
    ${includeCoPresenter ? `
      <div class="mp-form-item">
        <label class="mp-form-item__label">联合出品方</label>
        <div class="mp-form-item__content">
          <label role="radio" aria-checked="true"><input name="co-presenter" type="radio" value="有联合出品方" checked><span>有联合出品方</span></label>
          <label role="radio" aria-checked="false"><input name="co-presenter" type="radio" value="无联合出品方"><span>无联合出品方</span></label>
        </div>
      </div>
    ` : ""}
    <div role="dialog">确认选择无制作方<button type="button">确定</button></div>
    <script>
      document.querySelectorAll('input[type="radio"]').forEach((input) => {
        input.addEventListener('change', () => {
          document.querySelectorAll('input[name="' + input.name + '"]').forEach((item) => {
            item.closest('[role="radio"]').setAttribute('aria-checked', String(item.checked));
          });
        });
      });
    </script>
  `;
}

test("comic drama does not require the short-drama co-presenter field", { timeout: 15_000 }, async () => {
  const browser = await chromium.launch({ headless: true, executablePath: cachedChromiumExecutable });
  const page = await browser.newPage();
  try {
    await page.setContent(qualificationFormHtml(false));

    await fillIqiyiNoCompanyFields(page, {}, "comic-drama");

    assert.equal(await page.locator('input[name="producer"][value="无制作方"]').isChecked(), true);
    assert.equal(await page.getByText("联合出品方", { exact: true }).count(), 0);
  } finally {
    await browser.close();
  }
});

test("short drama still selects no co-presenter", { timeout: 15_000 }, async () => {
  const browser = await chromium.launch({ headless: true, executablePath: cachedChromiumExecutable });
  const page = await browser.newPage();
  try {
    await page.setContent(qualificationFormHtml(true));

    await fillIqiyiNoCompanyFields(page, {}, "short-drama");

    assert.equal(await page.locator('input[name="producer"][value="无制作方"]').isChecked(), true);
    assert.equal(
      await page.locator('input[name="co-presenter"][value="无联合出品方"]').isChecked(),
      true,
    );
  } finally {
    await browser.close();
  }
});

test("fills all paid short-drama settings", { timeout: 15_000 }, async () => {
  const browser = await chromium.launch({ headless: true, executablePath: cachedChromiumExecutable });
  const page = await browser.newPage();
  try {
    await page.setContent(paymentFormHtml);
    const payload = createIqiyiDramaTaskFixture().playlet;

    await fillIqiyiPaymentFields(page, {}, payload);

    assert.equal(await page.locator('input[name="payment"][value="付费"]').isChecked(), true);
    assert.equal(await page.locator('input[name="convertible"][value="是"]').isChecked(), true);
    assert.equal(await page.locator("#paid-start").inputValue(), "10");
  } finally {
    await browser.close();
  }
});

test("selects free without touching paid-only fields", { timeout: 15_000 }, async () => {
  const browser = await chromium.launch({ headless: true, executablePath: cachedChromiumExecutable });
  const page = await browser.newPage();
  try {
    await page.setContent(paymentFormHtml);
    const paidPayload = createIqiyiDramaTaskFixture().playlet;
    assert.equal(paidPayload.dramaType, "short-drama");
    assert.equal(paidPayload.paymentStatus, "付费");
    const {
      convertibleToFree: _convertibleToFree,
      paidStartEpisode: _paidStartEpisode,
      ...common
    } = paidPayload;
    const payload = iqiyiDramaTaskPayloadSchema.parse({ ...common, paymentStatus: "免费" });

    await fillIqiyiPaymentFields(page, {}, payload);

    assert.equal(await page.locator('input[name="payment"][value="免费"]').isChecked(), true);
    assert.equal(await page.locator("#paid-fields").isVisible(), false);
    assert.equal(await page.locator("#paid-start").inputValue(), "");
  } finally {
    await browser.close();
  }
});
