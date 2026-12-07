import type { Locator, Page } from "playwright";
import { cleanupEpisodeUploadFiles, prepareEpisodeUploadFiles, type PreparedEpisodeUploadFiles } from "@dramabridge/media-assets";
import type { KuaishouDramaTaskConfig, KuaishouDramaPublishVariant, KuaishouDramaRuntimeOptions } from "../shared/types.js";
import { resolveKuaishouEpisodeCoverFile } from "../shared/cover-materials.js";
import { getKuaishouDramaLocalEpisodeVideoRoot } from "../shared/local-episode-videos.js";
import { resolveUploadAssetFile } from "./upload/remote-assets.js";
import { readMissingKuaishouEpisodes } from "./new-existing-drama.js";
import { log } from "./browser-session.js";
import { fitNewKuaishouEpisodeCrop, prepareNewKuaishouCropImage } from "./new-image-crop.js";

async function batchDrawer(page: Page, name: string) {
  await page.getByRole("button", { name: /批量编辑/ }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
  const drawer = page.locator(".ant-drawer-open");
  await drawer.waitFor({ state: "visible" });
  await drawer.getByText("全选", { exact: true }).click();
  return drawer;
}

async function confirmBatch(page: Page, drawer: Locator) {
  await drawer.getByRole("button", { name: "确定", exact: true }).click();
  const confirmation = page.locator(".ant-modal:visible").filter({ hasText: "批量配置剧集信息将会覆盖原有内容" });
  await confirmation.getByRole("button", { name: "确定", exact: true }).click();
}

/** The new episode editor holds uploaded files locally until Next persists episodeInfo. */
export async function ensureNewKuaishouEpisodeSlots(page: Page, expected: number) {
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > 1000) throw new Error("KUAISHOU_NEW_EPISODE_COUNT_INVALID");
  await page.getByRole("tab", { name: "正片", exact: true }).click();
  await page.locator(".ant-spin-spinning").waitFor({ state: "hidden", timeout: 60_000 });
  const titles = page.locator('input[placeholder="请输入本集标题"]');
  const add = page.getByRole("button", { name: /上传新剧集/ });
  await add.waitFor({ state: "visible" });
  let current = await titles.count();
  if (current > expected) throw new Error(`KUAISHOU_NEW_EPISODE_COUNT_EXCEEDED: actual=${current}; expected=${expected}; 已保留原有剧集`);
  // Add one verified slot at a time. The site's uncontrolled InputNumber can clear
  // its pending value before its React onBlur callback consumes it.
  while (current < expected) {
    await add.click();
    await page.waitForFunction(before => document.querySelectorAll('input[placeholder="请输入本集标题"]').length > before, current, { timeout: 5_000 });
    const next = await titles.count();
    if (next !== current + 1) throw new Error(`KUAISHOU_NEW_EPISODE_COUNT_CHANGED: before=${current}; after=${next}`);
    current = next;
  }
}

export async function fillNewKuaishouEpisodes(page: Page, task: KuaishouDramaTaskConfig, variant: KuaishouDramaPublishVariant, resourceName: string, options: KuaishouDramaRuntimeOptions) {
  log(options, `[kuaishou-drama] 新版剧集编辑：准备 ${task.episodeCount} 集`);
  await ensureNewKuaishouEpisodeSlots(page, task.episodeCount);
  log(options, "[kuaishou-drama] 新版批量设置剧集标题和封面");
  const titleDrawer = await batchDrawer(page, "批量编辑标题和封面");
  await titleDrawer.getByPlaceholder("请输入剧集标题").fill(variant.title);
  const cover = await resolveUploadAssetFile(resolveKuaishouEpisodeCoverFile(task, variant.kind), options, "new-episode-cover", "episode cover");
  await titleDrawer.locator('input[type="file"]').setInputFiles([]);
  await titleDrawer.locator('input[type="file"]').setInputFiles(await prepareNewKuaishouCropImage(cover, "episode", options));
  const crop = page.getByRole("dialog", { name: "裁剪封面", exact: true });
  await crop.waitFor({ state: "visible", timeout: 15_000 });
  await crop.locator("img").waitFor({ state: "visible" });
  await fitNewKuaishouEpisodeCrop(page, crop);
  await crop.getByRole("button", { name: "确认裁剪", exact: true }).click();
  await crop.waitFor({ state: "hidden", timeout: 60_000 });
  await titleDrawer.locator('[class*="inlineUploaded___"], [class*="cardUploaded___"]').waitFor({ state: "visible", timeout: 60_000 });
  await confirmBatch(page, titleDrawer);
  await titleDrawer.waitFor({ state: "hidden" });
  let prepared: PreparedEpisodeUploadFiles | undefined;
  try {
    if (!options.assetDownloadDir) throw new Error("KUAISHOU_DRAMA_EPISODE_UPLOAD_ASSET_DIR_REQUIRED");
    prepared = await prepareEpisodeUploadFiles({ localEpisodeVideoRoot: getKuaishouDramaLocalEpisodeVideoRoot(options), resourceName, uploadRootDir: options.assetDownloadDir, uploadBaseName: variant.title });
    if (prepared.files.length !== task.episodeCount) throw new Error(`KUAISHOU_NEW_EPISODE_COUNT_MISMATCH: ${prepared.files.length}/${task.episodeCount}`);
    const drawer = await batchDrawer(page, "批量上传视频");
    log(options, `[kuaishou-drama] 新版批量选择 ${prepared.files.length} 个视频文件`);
    await drawer.locator('input[type="file"][multiple]').setInputFiles(prepared.files, { timeout: 20 * 60_000 });
    const rows = drawer.locator('[class*="videoFileRow___"]');
    if (await rows.count() !== task.episodeCount) throw new Error("KUAISHOU_NEW_BATCH_SELECTION_INCOMPLETE");
    const checkbox = drawer.locator('input[type="checkbox"]');
    if (await checkbox.isChecked()) await checkbox.uncheck();
    await confirmBatch(page, drawer);
    const deadline = Date.now() + Math.max(1, options.videoUploadTimeoutMinutes ?? 120) * 60_000;
    let lastReady = -1;
    while (await drawer.isVisible()) {
      options.signal?.throwIfAborted();
      const ready = await drawer.locator('[class*="videoFileSuccessTag___"]').count();
      if (ready !== lastReady) { log(options, `[kuaishou-drama] 新版视频上传 ${ready}/${task.episodeCount}`); lastReady = ready; }
      const error = drawer.locator('[class*="videoFileErrorMsg___"]');
      if (await error.count()) throw new Error(`KUAISHOU_NEW_VIDEO_UPLOAD_FAILED: ${(await error.allInnerTexts()).join("; ")}`);
      if (Date.now() >= deadline) throw new Error("KUAISHOU_NEW_VIDEO_UPLOAD_TIMEOUT");
      await page.waitForTimeout(2_000);
    }
    const agreement = page.locator("label.ant-checkbox-wrapper").filter({ hasText: "付费短剧经营者服务协议" });
    await agreement.locator('input[type="checkbox"]').check();
    const seriesId = Number(new URL(page.url()).searchParams.get("seriesId"));
    await page.getByRole("button", { name: "下一步", exact: true }).click();
    await page.waitForURL(/\/create\/(?:sale-info|audit)/, { timeout: 60_000 });
    const missing = await readMissingKuaishouEpisodes(page, seriesId, task.episodeCount);
    if (missing.length) throw new Error(`KUAISHOU_NEW_SAVED_EPISODES_MISSING: ${missing.join(",")}`);
  } finally { if (prepared) await cleanupEpisodeUploadFiles(prepared); }
}
