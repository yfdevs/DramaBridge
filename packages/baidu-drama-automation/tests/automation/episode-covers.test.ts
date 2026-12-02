import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { ensureBaiduEpisodeCovers } from "../../src/automation/episode-covers.js";

const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";
const files = { portrait: "not-needed.png", landscape: "not-needed.png" };
const card = (vertical: boolean, horizontal: boolean) => `<div class="test-selfVideo">
  <div class="test-num">第1集</div>
  <div class="test-verticalCover" ${vertical ? `style="background-image:url('${image}')"` : ""}><div class="test-replaceCover">更换</div></div>
  <div class="test-horizontalCover" ${horizontal ? `style="background-image:url('${image}')"` : ""}><div class="test-replaceCover">更换</div></div>
  <div>改剧集</div></div>`;

test("waits for both automatic episode covers even after upload completion", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(card(true, false));
    await page.evaluate((image) => {
      setTimeout(() => {
        (document.querySelector('.test-horizontalCover') as HTMLElement).style.backgroundImage = `url('${image}')`;
      }, 100);
    }, image);
    await ensureBaiduEpisodeCovers(page, 1, files, { automaticWaitMs: 2000 });
    assert.equal(await page.locator('.test-horizontalCover').evaluate(e => getComputedStyle(e).backgroundImage.includes('data:image')), true);
  } finally { await browser.close(); }
});

test("repairs only missing episode covers through the upload dialog", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  const dir = await mkdtemp(path.join(tmpdir(), "baidu-episode-covers-"));
  try {
    const file = path.join(dir, "cover.png");
    await writeFile(file, Buffer.from(image.split(',')[1]!, 'base64'));
    const page = await browser.newPage();
    await page.setContent(card(true, false) + card(false, false) + `<script>
      window.uploads = 0;
      document.querySelectorAll('.test-replaceCover').forEach(button => button.onclick = () => {
        const slot = button.parentElement;
        const dialog = document.createElement('div');
        dialog.className = 'cheetah-modal-wrap';
        dialog.innerHTML = '<input type="file" accept="image/*"><button disabled>确认</button>';
        document.body.append(dialog);
        dialog.querySelector('input').onchange = () => { dialog.querySelector('button').disabled = false; };
        dialog.querySelector('button').onclick = () => {
          window.uploads++;
          slot.style.backgroundImage = ${JSON.stringify(`url('${image}')`)};
          dialog.remove();
        };
      });
    </script>`);
    const repaired: string[] = [];
    await ensureBaiduEpisodeCovers(page, 2, { portrait: file, landscape: file }, {
      automaticWaitMs: 0, onRepair: message => repaired.push(message),
    });
    assert.equal(await page.evaluate(() => (window as Window & { uploads: number }).uploads), 3);
    assert.deepEqual(repaired, ["补齐第1集横版封面", "补齐第2集竖版封面", "补齐第2集横版封面"]);
  } finally { await browser.close(); await rm(dir, { recursive: true, force: true }); }
});

test("rejects missing episode cards instead of considering a partial list ready", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(card(true, true));
    await assert.rejects(ensureBaiduEpisodeCovers(page, 2, files), /COVER_COUNT_MISMATCH/);
    await assert.rejects(ensureBaiduEpisodeCovers(page, 0, files), /COVER_COUNT_MISMATCH/);
  } finally { await browser.close(); }
});
