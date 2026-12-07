import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { fitNewKuaishouEpisodeCrop, maximizeNewKuaishouDramaCrop } from "../../src/automation/new-image-crop.js";

const image = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='672' height='420'%3E%3Crect width='672' height='420' fill='red'/%3E%3C/svg%3E";

async function dramaFixture(page: Page, mode: "draw" | "stuck" | "shifted") {
  await page.setContent(`<div role="dialog"><div class="ReactCrop" style="position:relative;display:inline-block;line-height:0">
    <img src="${image}" width="336" height="210" draggable="false">
    <div class="ReactCrop__crop-selection" style="position:absolute;left:33.6px;top:21px;width:268.8px;height:168px;pointer-events:none;border:0;background:#0002"></div>
    </div><button id="confirm" onclick="this.dataset.confirmed='true'">确认</button></div>`);
  await page.evaluate("globalThis.__name = fn => fn");
  await page.evaluate(mode => {
    const cropper = document.querySelector<HTMLElement>(".ReactCrop")!;
    const selection = cropper.querySelector<HTMLElement>(".ReactCrop__crop-selection")!;
    let start: { x: number; y: number } | undefined;
    cropper.addEventListener("pointerdown", event => {
      if (mode === "stuck") return;
      const bounds = cropper.getBoundingClientRect();
      start = { x: event.clientX - bounds.x, y: event.clientY - bounds.y };
    });
    window.addEventListener("pointermove", event => {
      if (!start) return;
      const bounds = cropper.getBoundingClientRect();
      const width = Math.min(bounds.width, Math.max(0, event.clientX - bounds.x - start.x));
      const height = Math.min(bounds.height, Math.max(0, event.clientY - bounds.y - start.y));
      Object.assign(selection.style, {
        left: `${start.x + (mode === "shifted" ? 8 : 0)}px`, top: `${start.y}px`,
        width: `${width}px`, height: `${height}px`,
      });
    });
    window.addEventListener("pointerup", () => { start = undefined; });
  }, mode);
}

async function episodeFixture(page: Page, mismatch = false) {
  await page.setContent(`<div role="dialog" style="position:relative;width:420px;height:420px">
    <img alt="待裁剪封面" src="${image}" draggable="false" style="position:absolute;pointer-events:none">
    <div class="cropFrame___fixture" style="position:absolute;left:100px;top:70px;width:180px;height:240px;border:0;background:#0001"></div>
    <div class="zoomControls___fixture" style="position:absolute;left:0;top:340px"><button>放大</button><button id="minus">缩小</button></div>
    <button id="confirm" style="position:absolute;top:380px" onclick="this.dataset.confirmed='true'">确认</button>
    </div>`);
  await page.evaluate("globalThis.__name = fn => fn");
  await page.evaluate(mismatch => {
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const img = dialog.querySelector<HTMLImageElement>("img")!;
    const minus = document.querySelector<HTMLButtonElement>("#minus")!;
    let zoomSteps = mismatch ? 0 : 3;
    let left = 114, top = 58;
    let clicks = 0;
    const render = () => {
      const zoom = 1 + zoomSteps * 0.2;
      Object.assign(img.style, { left: `${left}px`, top: `${top}px`, width: `${(mismatch ? 200 : 180) * zoom}px`, height: `${240 * zoom}px` });
      minus.disabled = zoomSteps === 0;
      minus.dataset.clicks = String(clicks);
    };
    render();
    minus.addEventListener("click", () => { clicks++; zoomSteps--; render(); });
    dialog.querySelector(".cropFrame___fixture")!.addEventListener("mousedown", event => {
      const start = event as MouseEvent;
      const initial = { left, top };
      const move = (event: MouseEvent) => {
        left = initial.left + event.clientX - start.clientX;
        top = initial.top + event.clientY - start.clientY;
        render();
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", () => window.removeEventListener("mousemove", move), { once: true });
    });
  }, mismatch);
}

void test("new croppers preserve the complete composition and block confirmation on bad geometry", async t => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL("../../../../.cache/playwright-browsers", import.meta.url));
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    const page = await browser.newPage();
    await t.test("horizontal ReactCrop expands the centered 80% default to the complete image", async () => {
      await dramaFixture(page, "draw");
      const dialog = page.getByRole("dialog");
      const original = await dialog.locator(".ReactCrop__crop-selection").boundingBox();
      assert.ok(original && original.width < 270);
      await maximizeNewKuaishouDramaCrop(page, dialog);
      const bounds = await dialog.locator("img").boundingBox();
      const crop = await dialog.locator(".ReactCrop__crop-selection").boundingBox();
      assert.ok(bounds && crop);
      assert.ok(Math.abs(bounds.width - crop.width) <= 1.1);
      assert.ok(Math.abs(bounds.height - crop.height) <= 1.1);
      assert.ok(Math.abs(bounds.x - crop.x) <= 1);
      assert.ok(Math.abs(bounds.y - crop.y) <= 1);
    });
    await t.test("horizontal crops that remain small or shift off the image cannot be confirmed", async () => {
      for (const mode of ["stuck", "shifted"] as const) {
        await dramaFixture(page, mode);
        await assert.rejects(async () => {
          await maximizeNewKuaishouDramaCrop(page, page.getByRole("dialog"));
          await page.locator("#confirm").click();
        }, /KUAISHOU_NEW_CROP_NOT_MAXIMIZED/);
        assert.equal(await page.locator("#confirm").getAttribute("data-confirmed"), null);
      }
    });
    await t.test("episode crop zooms to its minimum and moves the complete image into the frame center", async () => {
      await episodeFixture(page);
      const dialog = page.getByRole("dialog");
      await fitNewKuaishouEpisodeCrop(page, dialog);
      assert.equal(await page.locator("#minus").getAttribute("data-clicks"), "3");
      assert.equal(await page.locator("#minus").isEnabled(), false);
      const bounds = await dialog.locator("img").boundingBox();
      const crop = await dialog.locator('[class*="cropFrame___"]').boundingBox();
      assert.ok(bounds && crop);
      for (const property of ["width", "height", "x", "y"] as const) assert.ok(Math.abs(bounds[property] - crop[property]) < 1);
    });
    await t.test("a minimum zoom that still crops an edge blocks the episode confirmation", async () => {
      await episodeFixture(page, true);
      await assert.rejects(async () => {
        await fitNewKuaishouEpisodeCrop(page, page.getByRole("dialog"));
        await page.locator("#confirm").click();
      }, /KUAISHOU_NEW_CROP_NOT_FITTED/);
      assert.equal(await page.locator("#confirm").getAttribute("data-confirmed"), null);
    });
  } finally {
    await browser.close();
  }
});
