import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluateKuaishouCropCoverage,
  maximizeKuaishouImageCropArea,
  type KuaishouCropRect,
} from "../../src/automation/image-crop.js";

void test("maximizes fixed-ratio crops despite handle offsets and asynchronous geometry", async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(
    new URL("../../../../.cache/playwright-browsers", import.meta.url),
  );
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    const page = await browser.newPage();
    // tsx preserves names on callbacks serialized into the browser.
    await page.evaluate("globalThis.__name = (fn) => fn");
    for (const ratio of [1.6046, 0.75, 1.5]) {
      await page.setContent(`<div role="dialog"><div class="vue-cropper" style="position:relative;width:416px;height:400px">
        <div class="cropper-box" style="position:absolute;inset:0">
          <div class="cropper-box-canvas" style="position:absolute;left:-400px;top:-400px;width:1200px;height:1200px">
            <img alt="cropper-img" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1200' height='1200'/%3E">
          </div>
        </div>
        <div class="cropper-crop-box" style="position:absolute">
          <span class="cropper-face" style="position:absolute;inset:0"></span>
          <span class="crop-point point8" style="position:absolute;right:-3px;bottom:-3px;width:6px;height:6px"></span>
        </div>
      </div></div>`);
      await page.evaluate((ratio) => {
        if (ratio === 1.5) {
          // Hidden task tabs can stop producing frames entirely.
          window.requestAnimationFrame = () => 0;
        }
        const crop = document.querySelector<HTMLElement>(".cropper-crop-box")!;
        let width = 200, height = width / ratio, left = 41.6, top = 40.3;
        const render = () => Object.assign(crop.style, {
          width: `${width}px`, height: `${height}px`, left: `${left}px`, top: `${top}px`,
        });
        render();
        for (const selector of [".cropper-face", ".point8"]) {
          crop.querySelector(selector)!.addEventListener("mousedown", (event) => {
            const start = event as MouseEvent;
            const initial = { width, height, left, top };
            const move = (event: MouseEvent) => {
              queueMicrotask(() => {
                if (selector === ".point8") {
                  width = Math.min(initial.width + event.clientX - start.clientX, 416 - left, (400 - top) * ratio);
                  height = width / ratio;
                } else {
                  left = Math.max(0, Math.min(416 - width, initial.left + event.clientX - start.clientX));
                  top = Math.max(0, Math.min(400 - height, initial.top + event.clientY - start.clientY));
                }
                render();
              });
            };
            window.addEventListener("mousemove", move);
            window.addEventListener("mouseup", () => window.removeEventListener("mousemove", move), { once: true });
          });
        }
      }, ratio);
      const result = await maximizeKuaishouImageCropArea(page, page.getByRole("dialog"));
      assert.ok(Math.abs(result.after.width - Math.min(416, 400 * ratio)) < 0.1);
      assert.ok(Math.abs(result.after.height - Math.min(400, 416 / ratio)) < 0.1);
      assert.equal(result.coverage.covers, true);
      // Already-maximized crops should remain valid on a second pass.
      const again = await maximizeKuaishouImageCropArea(page, page.getByRole("dialog"));
      assert.equal(again.after.width, result.after.width);
    }
  } finally {
    await browser.close();
  }
});

function rect(left: number, top: number, width: number, height: number): KuaishouCropRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

void test("accepts an image that safely covers every crop edge", () => {
  const result = evaluateKuaishouCropCoverage(
    rect(100, 100, 348, 466),
    rect(92, 89, 367, 489),
  );

  assert.equal(result.covers, true);
  assert.deepEqual(result.overflow, {
    left: 8,
    top: 11,
    right: 11,
    bottom: 12,
  });
});

void test("rejects sub-pixel edge coverage that is vulnerable to browser rounding", () => {
  const result = evaluateKuaishouCropCoverage(
    rect(100, 100, 348, 466),
    rect(99.1, 98.5, 351.8, 469),
  );

  assert.equal(result.covers, false);
  assert.ok(result.overflow.left < result.safetyPx);
  assert.ok(result.overflow.top < result.safetyPx);
});

void test("rejects an image when any single crop edge is exposed", () => {
  const result = evaluateKuaishouCropCoverage(
    rect(100, 100, 348, 466),
    rect(90, 90, 357, 485),
  );

  assert.equal(result.covers, false);
  assert.equal(result.overflow.right, -1);
});
