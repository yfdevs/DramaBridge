import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { ensureBaiduEpisodeCovers } from "../../src/automation/episode-covers.js";

const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";
const files = { portrait: "not-needed.png", landscape: "not-needed.png" };
const placeholder = {
  portrait: "https://pic.rmb.bdstatic.com/54339722e9ad4f6439bee8a46720d96d.svg+xml",
  landscape: "https://pic.rmb.bdstatic.com/282cf76964d0854681a8d4ecdd4fbf94.svg+xml",
};

// Cover detection checks the CSS URL. Keep Baidu's actual placeholder names
// without depending on the CDN to finish loading the test document.
async function coverTestPage(browser: Browser) {
  const page = await browser.newPage();
  await page.route("https://pic.rmb.bdstatic.com/**", route => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
  }));
  return page;
}

const card = (vertical: boolean, horizontal: boolean, episode = 1) => `<div class="test-selfVideo">
  <div class="test-num">第${episode}集</div>
  <div class="test-verticalCover" style="background-image:url('${vertical ? image : placeholder.portrait}')"><div class="test-replaceCover">更换</div></div>
  <div class="test-horizontalCover" style="background-image:url('${horizontal ? image : placeholder.landscape}')"><div class="test-replaceCover">更换</div></div>
  <div>改剧集</div></div>`;

test("waits for both automatic episode covers even after upload completion", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await coverTestPage(browser);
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
    const page = await coverTestPage(browser);
    const warnedCard = card(true, true, 4).replace('<div>改剧集', '<div class="test-coverWarn"><span>横封面缺失</span></div><div>改剧集');
    await page.setContent(warnedCard + card(false, false, 2) + `<script>
      window.uploads = 0;
      window.attempts = 0;
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape') document.querySelector('.cheetah-modal-wrap')?.remove();
      });
      document.querySelectorAll('.test-replaceCover').forEach(button => button.onclick = () => {
        const slot = button.parentElement;
        const dialog = document.createElement('div');
        dialog.className = 'cheetah-modal-wrap';
        dialog.innerHTML = '<input type="file" accept="image/*"><button disabled>确认</button>';
        document.body.append(dialog);
        dialog.querySelector('input').onchange = () => {
          dialog.querySelector('button').disabled = false;
          if (++window.attempts === 1) dialog.insertAdjacentHTML('beforeend',
            '<div class="image-wrapper"><div class="error-text">上传失败</div></div>');
        };
        dialog.querySelector('button').onclick = () => {
          if (dialog.querySelector('.error-text')) throw new Error("Confirmed a failed upload");
          window.uploads++;
          slot.parentElement.querySelector('.test-coverWarn')?.remove();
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
    assert.equal(repaired.filter(message => message.includes("准备重新打开上传弹窗")).length, 1);
    assert.deepEqual(repaired.filter(message => message.startsWith("补齐")), ["补齐第4集横版封面", "补齐第2集竖版封面", "补齐第2集横版封面"]);
  } finally { await browser.close(); await rm(dir, { recursive: true, force: true }); }
});

test("rejects missing episode cards instead of considering a partial list ready", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await coverTestPage(browser);
    await page.setContent(card(true, true));
    await assert.rejects(ensureBaiduEpisodeCovers(page, 2, files, { automaticWaitMs: 0 }), /COVER_COUNT_MISMATCH/);
    await assert.rejects(ensureBaiduEpisodeCovers(page, 0, files), /COVER_COUNT_MISMATCH/);
  } finally { await browser.close(); }
});

test("preserves episode identity across reordered cards and repairs a late cover rollback", async (t) => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const dir = await mkdtemp(path.join(tmpdir(), "baidu-cover-races-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const page = await coverTestPage(browser);
  const first = path.join(dir, "episode-1.png");
  const second = path.join(dir, "episode-2.png");
  for (const file of [first, second]) await writeFile(file, Buffer.from(image.split(",")[1]!, "base64"));

  await page.setContent(card(false, true, 1) + card(false, true, 2));
  await page.evaluate(({ image, placeholder }) => {
    document.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      if (!target.matches(".test-replaceCover")) return;
      const slot = target.parentElement!;
      const dialog = document.createElement("div");
      dialog.className = "cheetah-modal-wrap";
      dialog.innerHTML = '<input type="file" accept="image/*"><button disabled>确认</button>';
      document.body.append(dialog);
      const input = dialog.querySelector("input")!;
      const confirm = dialog.querySelector("button")!;
      input.onchange = () => { confirm.disabled = false; };
      confirm.onclick = () => {
        const episode = slot.parentElement!.querySelector(".test-num")!.textContent;
        const entry = document.createElement("output");
        entry.textContent = episode + "/" + input.files![0].name;
        document.body.append(entry);
        dialog.remove();
        // The crop request completes after close. A stale response for episode 1 then arrives.
        setTimeout(() => {
          slot.style.backgroundImage = `url('${image}')`;
          if (episode === "第2集") {
            const firstCard = Array.from(document.querySelectorAll(".test-selfVideo"))
              .find(card => card.querySelector(".test-num")!.textContent === "第1集")!;
            firstCard.querySelector<HTMLElement>(".test-verticalCover")!.style.backgroundImage = `url('${placeholder}')`;
          }
        }, 40);
      };
    });
  }, { image, placeholder: placeholder.portrait });

  const resolved: number[] = [];
  await ensureBaiduEpisodeCovers(page, 2, files, {
    automaticWaitMs: 0,
    resolveFile: async (episode) => {
      if (!resolved.length) {
        await page.locator(".test-selfVideo").last().evaluate(card => document.body.prepend(card));
      }
      resolved.push(episode);
      return episode === 1 ? first : second;
    },
  });
  assert.deepEqual(await page.locator("output").allTextContents(),
    ["第1集/episode-1.png", "第2集/episode-2.png", "第1集/episode-1.png"]);
});

test("rejects duplicate or unreadable episode identities before selecting a frame", async (t) => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const page = await coverTestPage(browser);
  for (const html of [card(true, true) + card(true, true), card(true, true) + card(true, true, 2).replace("第2集", "加载中")]) {
    await page.setContent(html);
    await assert.rejects(ensureBaiduEpisodeCovers(page, 2, files, { automaticWaitMs: 0 }), /EPISODE_COVER_IDENTITY/);
  }
});

test("waits for a late card and its cover slots to mount in separate updates", async (t) => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const page = await coverTestPage(browser);
  await page.setContent(card(true, true, 1));
  await page.evaluate(({ html }) => {
    setTimeout(() => {
      document.body.insertAdjacentHTML("beforeend", html);
      const slot = document.querySelectorAll(".test-horizontalCover")[1];
      const parent = slot.parentElement!;
      slot.remove();
      setTimeout(() => parent.append(slot), 800);
    }, 50);
  }, { html: card(true, true, 2) });
  await ensureBaiduEpisodeCovers(page, 2, files, { automaticWaitMs: 3000 });
});

test("detects a missing orientation masked by a duplicate slot on another card", async (t) => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const page = await coverTestPage(browser);
  await page.setContent(card(true, true, 1) + card(true, true, 2));
  await page.evaluate(() => {
    document.querySelector(".test-selfVideo")!.append(document.querySelectorAll(".test-horizontalCover")[1]);
  });
  await assert.rejects(ensureBaiduEpisodeCovers(page, 2, files, { automaticWaitMs: 0 }), /EPISODE_COVER_IDENTITY/);
});

test("stops with the affected episode when stale responses repeatedly undo completed repairs", async (t) => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const dir = await mkdtemp(path.join(tmpdir(), "baidu-cover-rollback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "cover.png");
  await writeFile(file, Buffer.from(image.split(",")[1]!, "base64"));
  const page = await coverTestPage(browser);
  await page.setContent(card(false, false, 7));
  await page.evaluate(({ image, placeholder }) => {
    document.querySelectorAll<HTMLElement>(".test-replaceCover").forEach(button => {
      button.onclick = () => {
        const current = button.parentElement!;
        const dialog = document.createElement("div");
        dialog.className = "cheetah-modal-wrap";
        dialog.innerHTML = '<input type="file"><button disabled>确认</button>';
        document.body.append(dialog);
        const confirm = dialog.querySelector("button")!;
        dialog.querySelector("input")!.onchange = () => { confirm.disabled = false; };
        confirm.onclick = () => {
          const other = current.matches(".test-horizontalCover") ? ".test-verticalCover" : ".test-horizontalCover";
          document.querySelector<HTMLElement>(other)!.style.backgroundImage = `url('${placeholder}')`;
          current.style.backgroundImage = `url('${image}')`;
          dialog.remove();
        };
      };
    });
  }, { image, placeholder: placeholder.portrait });
  const repairs: string[] = [];
  await assert.rejects(
    ensureBaiduEpisodeCovers(page, 1, { portrait: file, landscape: file }, {
      automaticWaitMs: 0, onRepair: message => repairs.push(message),
    }),
    /EPISODE_COVERS_NOT_READY.*第7集竖版/,
  );
  assert.equal(repairs.length, 4);
});
