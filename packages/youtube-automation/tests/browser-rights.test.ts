import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { resolveYoutubeBrowserExecutable } from "../src/browser-executable.js";
import { applyYoutubeBrowserRights } from "../src/browser-rights.js";

test("opens the video's rights page, applies all five settings and verifies the saved values", async t => {
  const executable = await resolveYoutubeBrowserExecutable().catch(() => undefined);
  if (!executable) return t.skip("No installed Chrome/Edge");
  const browser = await chromium.launch({ executablePath: executable.path, headless: true });
  try {
    for (const enabled of [false, true]) {
    const page = await browser.newPage();
    const video = "https://studio.youtube.com/video/abcdefghijk";
    await page.route(video + "/edit", route => route.fulfill({
      contentType: "text/html; charset=utf-8", body: '<a href="rights">权利管理</a>',
    }));
    await page.route(video + "/rights", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<h1>权利管理</h1>
        <select aria-label="上传政策"><option>默认</option><option>Monetize in all countries</option></select>
        <label><input type="checkbox" id="enabled" ${enabled ? "" : "checked"}>开启 Content ID 匹配</label>
        <select aria-label="匹配政策" hidden><option>默认</option><option>Block in all countries</option></select>
        <label><input type="radio" id="world">全球</label>
        <button id="asset">资产类型 <span>电视剧集</span></button><div role="option" hidden>网络</div>
        <input aria-label="资产标题（必填）" id="assetTitle" value="静音版">
        <button id="save">保存</button>
        <script>
        const [upload,match] = document.querySelectorAll('select');
        const option = document.querySelector('[role=option]');
        enabled.onchange = () => match.hidden = !enabled.checked;
        asset.onclick = () => option.hidden = false;
        option.onclick = () => { asset.lastElementChild.textContent = option.textContent; option.hidden = true; };
        save.onclick = () => {
          sessionStorage.settings = JSON.stringify([upload.value, enabled.checked, match.value, world.checked, asset.lastElementChild.textContent, assetTitle.value]);
          save.disabled = true;
        };
        if (sessionStorage.settings) {
          [upload.value, enabled.checked, match.value, world.checked, asset.lastElementChild.textContent, assetTitle.value] = JSON.parse(sessionStorage.settings);
          enabled.onchange(); save.disabled = true; assetTitle.disabled = true; asset.disabled = true;
        }
        </script>`,
    }));
    await page.goto(video + "/edit");
    await applyYoutubeBrowserRights(page, async () => {}, "剧名 - 第5集 - MXS", enabled);
    assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.settings)), [
      "Monetize in all countries", enabled, enabled ? "Block in all countries" : "默认", true, "网络", "剧名 - 第5集 - MXS",
    ]);
    await page.close();
    }
  } finally {
    await browser.close();
  }
});
