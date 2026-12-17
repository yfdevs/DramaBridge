import { assetPaths, coverPath } from "@dramabridge/file-utils";
import type { Locator, Page } from "playwright";
import { prepareContainedImageVariant } from "@dramabridge/media-assets";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { KuaishouDramaRuntimeOptions } from "../shared/types.js";

/** Match the new cropper's exact ratio before opening it, retaining the old full-composition policy. */
export async function prepareNewKuaishouCropImage(file: string, kind: "drama" | "episode", options: KuaishouDramaRuntimeOptions) {
  if (!options.assetDownloadDir) throw new Error("KUAISHOU_DRAMA_ASSET_DOWNLOAD_DIR_REQUIRED");
  const digest = createHash("sha256").update(await readFile(file)).update(`new-crop-contain-v1:${kind}`).digest("hex").slice(0, 24);
  const directory = path.join(assetPaths(options.assetDownloadDir).covers, digest);
  await mkdir(directory, { recursive: true });
  const size = kind === "drama" ? { width: 672, height: 420 } : { width: 900, height: 1200 };
  const outputFile = coverPath(directory, size);
  if (!(await stat(outputFile).catch(() => undefined))?.size) {
    await prepareContainedImageVariant({ inputFile: file, outputFile, ...size, maxFileBytes: 4_800_000, jpegQuality: 94 });
  }
  return outputFile;
}

export async function maximizeNewKuaishouDramaCrop(page: Page, dialog: Locator) {
  const image = dialog.locator(".ReactCrop img");
  await image.waitFor({ state: "visible" });
  await image.evaluate(async node => { const image = node as HTMLImageElement; if (!image.complete) await image.decode(); });
  // Hover performs Playwright's stability check; modal scale-in otherwise shifts drag coordinates.
  await image.hover({ position: { x: 1, y: 1 } });
  const bounds = await image.boundingBox();
  if (!bounds || bounds.width < 10 || bounds.height < 10) throw new Error("KUAISHOU_NEW_CROP_IMAGE_NOT_READY");
  // Begin outside the centered default 80% crop to draw a new full-image crop.
  await page.mouse.move(bounds.x + 0.5, bounds.y + 0.5);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 0.5, bounds.y + bounds.height - 0.5, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(80);
  await dialog.locator(".ReactCrop__crop-selection").waitFor({ state: "visible" });
  const crop = await dialog.locator(".ReactCrop__crop-selection").boundingBox();
  if (!crop || Math.abs(crop.width - bounds.width) > 3 || Math.abs(crop.height - bounds.height) > 3
    || Math.abs(crop.x - bounds.x) > 3 || Math.abs(crop.y - bounds.y) > 3) {
    throw new Error(`KUAISHOU_NEW_CROP_NOT_MAXIMIZED: 未能保留完整横封面，已停止确认裁剪; image=${JSON.stringify(bounds)}; crop=${JSON.stringify(crop)}`);
  }
}

export async function fitNewKuaishouEpisodeCrop(page: Page, dialog: Locator) {
  const image = dialog.locator('img[alt="待裁剪封面"]');
  const frame = dialog.locator('[class*="cropFrame___"]');
  await frame.waitFor({ state: "visible" });
  await dialog.locator('[class*="zoomControls___"] button').first().hover();
  const zoomOut = dialog.locator('[class*="zoomControls___"] button').last();
  // The fixed crop frame already uses the maximum viewport. Zoom out to the minimum cover scale.
  for (let step = 0; await zoomOut.isEnabled(); step++) {
    if (step >= 60) throw new Error("KUAISHOU_NEW_CROP_ZOOM_LIMIT");
    await zoomOut.click();
    await page.waitForTimeout(80);
  }
  let bounds = await image.boundingBox();
  const crop = await frame.boundingBox();
  if (!bounds || !crop || bounds.width < 10) throw new Error("KUAISHOU_NEW_CROP_IMAGE_NOT_READY");
  const dx = crop.x + crop.width / 2 - bounds.x - bounds.width / 2;
  const dy = crop.y + crop.height / 2 - bounds.y - bounds.height / 2;
  if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
    const x = crop.x + crop.width / 2, y = crop.y + crop.height / 2;
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 8 }); await page.mouse.up();
    bounds = await image.boundingBox();
  }
  if (!bounds || Math.abs(bounds.width - crop.width) > 3 || Math.abs(bounds.height - crop.height) > 3
    || Math.abs(bounds.x - crop.x) > 3 || Math.abs(bounds.y - crop.y) > 3) {
    throw new Error("KUAISHOU_NEW_CROP_NOT_FITTED: 未能完整铺满单集封面，已停止确认裁剪");
  }
}
