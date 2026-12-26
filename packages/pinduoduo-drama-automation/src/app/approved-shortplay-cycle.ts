import { withTaskFailureDiagnostics } from "@dramabridge/automation-logging";
import { publishAllUploadedVideos, videoDescription } from "./publish-videos.js";
import { releaseLocalMaterial } from "@dramabridge/media-assets";
import { assertPinduoduoDramaTitle, confirmPinduoduoDramaCreation } from "./create-drama-result.js";
export { publishAllUploadedVideos } from "./publish-videos.js";
import type { BrowserContext, Locator, Page } from "playwright";
import { readdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
  listLocalPosterImages,
  prepareCroppedImageVariant,
} from "@dramabridge/media-assets";
import { collectApprovedShortplayPages, fetchApprovedShortplays, openShortplayManagePage } from "./shortplay-manage-page.js";
import { PinduoduoUploadQueue } from "./upload-queue.js";
import { preparePinduoduoResolutionRepair } from "./video-resolution-repair.js";
import { pinduoduoTaskPollIntervalMs } from "../shared/polling.js";
import { PINDUODUO_CREATOR_MANAGEMENT_LIST_URL } from "../shared/constants.js";
import { resolvePinduoduoCreator } from "./creator-account.js";
import { assertPinduoduoPublishAllowed, readPinduoduoPublishBlocker } from "./publish-blocker.js";
import { createPinduoduoUploadManifest, reconcilePinduoduoLegacyCheckpoint } from "./upload-manifest.js";
import type { PinduoduoUploadStore } from "../storage/upload-store.js";
import { pinduoduoUploadRecordKey } from "../storage/pinduoduo-upload-records-types.js";
import type {
  PinduoduoUploadRecord,
  PinduoduoUploadRecordStage,
} from "../storage/pinduoduo-upload-records-types.js";
import { log } from "../shared/logger.js";
import type { PinduoduoDramaRuntimeOptions, PinduoduoUploadProgress } from "../shared/types.js";

const CREATOR_PUBLISH_URL = "https://mcn.pinduoduo.com/home/creator/publish";
const VIDEO_EXTENSIONS = new Set([".mp4", ".wmv", ".mov", ".avi", ".m4v"]);
const DEFAULT_UPLOAD_VERIFY_TIMEOUT_MINUTES = 60;
const VIDEO_UPLOAD_INPUT_SELECTOR = 'input[data-testid="beast-core-upload-input"][accept*=".mp4"]';
const AI_CONTENT_DECLARATION_LABEL = "含AI生成内容";
const PLATFORM_UPLOAD_FAILURE_MARKER = "视频上传失败";
const POST_PUBLISH_SETTLE_MS = 10_000;
const EXISTING_DRAMA_LOOKUP_TIMEOUT_MS = 5 * 60_000;
const MAX_FILES_PER_UPLOAD_PAGE = 50;
const COVER_UPLOAD_TIMEOUT_MS = 5 * 60_000;
const COVER_UPLOAD_LOG_INTERVAL_MS = 5_000;
const VIDEO_UPLOAD_PROGRESS_LOG_INTERVAL_MS = 10_000;
const DRAMA_LIST_SCROLL_INTERVAL_MS = 120;
const DRAMA_LIST_BOTTOM_POLL_INTERVAL_MS = 400;
const DRAMA_LIST_STABLE_BOTTOM_POLLS = 10;

function throwIfRuntimeStopped(options: PinduoduoDramaRuntimeOptions): void {
  options.signal?.throwIfAborted();
}

function runtimeWasStopped(options: PinduoduoDramaRuntimeOptions): boolean {
  return options.signal?.aborted === true;
}

export function pinduoduoUploadVerifyTimeoutMs(options: PinduoduoDramaRuntimeOptions): number {
  const configured = Number.parseInt(
    String(options.config?.video?.videoUploadTimeoutMinutes ?? ""),
    10,
  );
  const minutes = Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_UPLOAD_VERIFY_TIMEOUT_MINUTES;
  return minutes * 60_000;
}

function creatorPublishUrl(options: PinduoduoDramaRuntimeOptions): string {
  const uid = options.config?.creatorUid?.trim();
  if (!uid) throw new Error("Pinduoduo creator UID is required.");
  return `${CREATOR_PUBLISH_URL}?uid=${encodeURIComponent(uid)}`;
}

function openRecordPage(
  context: BrowserContext,
  record: PinduoduoUploadRecord,
  options: PinduoduoDramaRuntimeOptions,
): Promise<Page> {
  return context.newPage().then(async (page) => {
    await page.goto(creatorPublishUrl(options), { waitUntil: "domcontentloaded", timeout: 60_000 });
    log(options, "info", "runtime", "opened creator video upload page", {
      title: record.title,
      uid: options.config?.creatorUid,
      url: page.url(),
    });
    return page;
  });
}

async function listVideoFiles(directory: string): Promise<string[]> {
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && VIDEO_EXTENSIONS.has(extname(entry.name).toLowerCase()))
    .map((entry) => join(directory, entry.name))
    .sort((left, right) =>
      basename(left).localeCompare(basename(right), "zh-CN", { numeric: true }),
    );
}

export function splitPinduoduoVideoFiles(files: string[]): string[][] {
  const batches: string[][] = [];
  for (let index = 0; index < files.length; index += MAX_FILES_PER_UPLOAD_PAGE) {
    batches.push(files.slice(index, index + MAX_FILES_PER_UPLOAD_PAGE));
  }
  return batches;
}

export function assertPinduoduoEpisodeFileCount(
  files: string[],
  expectedEpisodeCount: number | undefined,
): void {
  if (!expectedEpisodeCount || expectedEpisodeCount < 1) return;
  if (files.length !== expectedEpisodeCount) {
    throw new Error(
      `PINDUODUO_EPISODE_FILE_COUNT_MISMATCH: 应有 ${expectedEpisodeCount} 集，` +
        `本地实际发现 ${files.length} 个视频；为避免缺集或错集，已停止发布`,
    );
  }
}

function videoCardLocator(page: Page, fileName: string): Locator {
  return page
    .locator("p").filter({ hasText: new RegExp(`^\\s*文件名：${fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`) })
    .locator('xpath=ancestor::div[.//*[@data-testid="beast-core-select"]][1]');
}

export function firstVideoCardLocator(page: Page): Locator {
  return page
    .locator("p")
    .filter({ hasText: /^\s*文件名：/ })
    .first()
    .locator('xpath=ancestor::div[.//button[contains(.,"添加至已有短剧")]][1]');
}

function videoUploadSuccessMarker(page: Page, fileName: string): Locator {
  return videoCardLocator(page, fileName)
    .getByText("视频上传成功", { exact: true })
    .first();
}

async function readVideoDescription(editor: Locator, expected: string) {
  return editor.evaluate((element, text) => {
    const root = element as HTMLElement;
    // The editor appends a caret marker that isn't part of the description.
    const displayed = root.innerText.replace(/^[\s\u200b]+|[\s\u200b]+$/g, "");
    const sabo = root.closest(".sabo-root") ?? root.querySelector(".sabo-root");
    if (!sabo) return { matches: displayed === text, count: null };
    // Sabo can display a full title while its change callback still reports
    // an empty value. Its counter is populated by that callback, not the DOM.
    // Stay inside this editor's wrapper so an adjacent card cannot satisfy it.
    for (let p = sabo.parentElement; p; p = p.parentElement) {
      if (p.querySelectorAll(".sabo-root").length !== 1) break;
      const limit = [...p.querySelectorAll("span")].find(node =>
        /^\s*\/\s*500\s*$/.test(node.textContent ?? ""),
      );
      if (!limit) continue;
      const current = limit.previousElementSibling;
      const value = current?.textContent?.trim() ?? "";
      const count = current && getComputedStyle(current).visibility !== "hidden" &&
        current.getClientRects().length && /^\d+$/.test(value) ? Number(value) : 0;
      return { matches: displayed === text && count === text.length, count };
    }
    return { matches: false, count: 0 };
  }, expected, { timeout: 3_000 });
}

export async function ensureVideoDescriptions(page: Page, files: readonly string[]) {
  for (const file of files) {
    const name = basename(file);
    const expected = videoDescription(name);
    const editor = videoCardLocator(page, name).locator('[contenteditable="true"]:visible').first();
    await editor.waitFor({ state: "visible", timeout: 15_000 });
    let state = await readVideoDescription(editor, expected);
    if (state.matches && state.count !== null) {
      // Save the current model after upload progress updates have settled.
      await editor.focus();
      await editor.blur();
      state = await readVideoDescription(editor, expected);
    }
    if (state.matches) continue;
    for (let attempt = 1; attempt <= 3; attempt++) {
      // A long batch can re-render offscreen cards while earlier files upload.
      // Bring this specific editor back into view and let its counter settle.
      if (attempt > 1 && state.count !== null) {
        await editor.evaluate(node => node.scrollIntoView({ block: "center" }));
        await page.waitForTimeout(350);
      }
      await editor.click({ timeout: 10_000 });
      await editor.press("ControlOrMeta+a");
      await editor.press("Backspace");
      if (attempt > 1 && state.count !== null) await page.waitForTimeout(250);
      if (attempt === 1) await page.keyboard.insertText(expected);
      else if (attempt === 2) await editor.pressSequentially(expected, { delay: 35 });
      else {
        await editor.focus();
        await page.keyboard.insertText(expected);
        // Commit an actual keystroke in editors that ignore composition events.
        await editor.press("End");
        await editor.press("Space");
        await editor.press("Backspace");
      }
      if (state.count !== null) {
        // Give the asynchronous change handler time to receive the last edit.
        for (let n = 0; n < (attempt === 3 ? 40 : 12); n++) {
          if ((await readVideoDescription(editor, expected)).matches) break;
          await page.waitForTimeout(80);
        }
      }
      await editor.blur();
      if (attempt > 1 && state.count !== null) await page.waitForTimeout(250);
      state = await readVideoDescription(editor, expected);
      if (state.matches) break;
      if (attempt === 3) {
        const count = state.count === null ? "" : "，平台字数 " + state.count + "/" + expected.length;
        throw Error("视频描述未保存，已停止发布：" + name + count);
      }
    }
  }
}

export async function preparePinduoduoUploadCards(
  page: Page,
  files: string[],
  declarations: number | readonly number[] = 1,
) {
  await assertPinduoduoPublishAllowed(page);
  const choices = typeof declarations === "number" ? files.map(() => declarations) : declarations;
  if (choices.length !== files.length || choices.some(choice => ![1, 2, 3, 4].includes(choice))) {
    throw Error("视频与内容声明不匹配，已停止上传");
  }
  try {
    await page.locator(VIDEO_UPLOAD_INPUT_SELECTOR).setInputFiles(files);
    await page.locator("p", { hasText: "文件名：" }).first().waitFor({ state: "visible", timeout: 30_000 });
    await ensureVideoDescriptions(page, files);
    await applyPinduoduoDeclarations(page, files, choices);
  } catch (error) {
    await assertPinduoduoPublishAllowed(page);
    throw error;
  }
}

export async function applyPinduoduoDeclarations(page: Page, files: string[], choices: readonly number[]) {
  for (const [index, file] of files.entries()) {
    await selectVideoDeclaration(page, videoCardLocator(page, basename(file)), choices[index]);
  }
}

async function selectVideoDeclaration(page: Page, card: Locator, declaration: number): Promise<void> {
  const declarationSelect = card.locator('[data-testid="beast-core-select"]').first();
  if (declaration === 1) return selectAiContentDeclaration(page, declarationSelect);
  // Never infer a different declaration from the order of the dropdown options.
  await declarationSelect.locator('[data-testid="beast-core-select-header"]').first().click({ timeout: 10_000 });
  const dropdown = page.locator('[data-testid="beast-core-portal"]:visible').last();
  await dropdown.waitFor({ state: "visible", timeout: 10_000 });
  const option = dropdown.locator(`[data-value="${declaration}"]:visible`);
  if (await option.count() !== 1) throw Error("无法确认所选内容声明，已停止发布");
  await option.click({ timeout: 10_000 });
  await dropdown.waitFor({ state: "hidden", timeout: 5_000 });
}

export async function selectAiContentDeclaration(page: Page, declarationSelect: Locator): Promise<void> {
  const input = declarationSelect.locator('[data-testid="beast-core-select-htmlInput"]').first();
  await input.waitFor({ state: "attached", timeout: 10_000 });
  if ((await input.inputValue()) === AI_CONTENT_DECLARATION_LABEL) return;

  const trigger = declarationSelect.locator('[data-testid="beast-core-select-header"]').first();
  await trigger.click({ timeout: 10_000 });
  const dropdown = page.locator('[data-testid="beast-core-portal"]:visible').last();
  await dropdown.waitFor({ state: "visible", timeout: 10_000 });

  const option = dropdown
    .getByText(AI_CONTENT_DECLARATION_LABEL, { exact: true })
    .filter({ visible: true })
    .last();
  await option.waitFor({ state: "visible", timeout: 10_000 });
  await option.click({ timeout: 10_000 });
  await dropdown.waitFor({ state: "hidden", timeout: 5_000 });

  const selectionDeadline = Date.now() + 5_000;
  while ((await input.inputValue().catch(() => "")) !== AI_CONTENT_DECLARATION_LABEL) {
    if (Date.now() >= selectionDeadline) {
      throw new Error(`PINDUODUO_AI_CONTENT_DECLARATION_NOT_SELECTED: ${AI_CONTENT_DECLARATION_LABEL}`);
    }
    await page.waitForTimeout(100);
  }
}

export type PinduoduoFailedVideo = { file: string; reasons: string[] };
type UploadVerification = { rejected: boolean; reasons: string[]; failedFiles: PinduoduoFailedVideo[] };
export type PinduoduoUploadRecovery = {
  prepare: (file: string) => Promise<string>;
  onRetry?: (failure: PinduoduoFailedVideo) => void;
};

export async function readPlatformUploadFailure(page: Page, files: string[]): Promise<UploadVerification> {
  const blocker = await readPinduoduoPublishBlocker(page);
  if (blocker) return { rejected: true, reasons: [blocker], failedFiles: files.map(file => ({ file, reasons: [blocker] })) };
  const failedFiles: PinduoduoFailedVideo[] = [];
  for (const file of files) {
    // The filename and upload status share this parent on the actual publish page.
    // Scope reasons here so descriptions, notices and other episodes cannot leak in.
    const status = page.locator("p").filter({ hasText: new RegExp(`^\\s*文件名：${basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`) })
      .locator("..");
    if (await status.count() !== 1) continue;
    const reasons = await status.evaluate((element, marker) => {
      const uploadStatus = element.querySelector(":scope > p")?.nextElementSibling;
      if (!uploadStatus?.textContent?.includes(marker)) return null;
      const warnings = [...uploadStatus.querySelectorAll('[data-testid="beast-core-icon-warning-circle_filled"]')]
        .map(icon => icon.parentElement?.textContent?.trim() ?? "").filter(Boolean);
      if (warnings.length) return [...new Set(warnings)];
      const spans = [...uploadStatus.querySelectorAll("span")].map(span => span.textContent?.trim() ?? "")
        .filter(text => text.length > 0 && text.length < 150 && !text.includes(marker) && /不能|不得|不支持|超过|低于/.test(text));
      return spans.length ? [...new Set(spans)] : [marker];
    }, PLATFORM_UPLOAD_FAILURE_MARKER);
    if (reasons) failedFiles.push({ file, reasons });
  }
  return {
    rejected: failedFiles.length > 0,
    reasons: failedFiles.map(failure => `${basename(failure.file)}：${failure.reasons.join("；")}`),
    failedFiles,
  };
}

export async function countPinduoduoUploadedVideos(page: Page, files: string[]) {
  let uploadedCount = 0;
  for (const file of files) {
    const successMarker = videoUploadSuccessMarker(page, basename(file));
    if (await successMarker.isVisible().catch(() => false)) uploadedCount += 1;
  }
  return uploadedCount;
}

export async function waitForPinduoduoVideoUploads(
  page: Page,
  files: string[],
  timeoutMs: number,
  onProgress?: (uploadedCount: number, totalCount: number, elapsedSeconds: number) => void,
  signal?: AbortSignal,
  recovery?: PinduoduoUploadRecovery,
): Promise<UploadVerification> {
  const startedAt = Date.now();
  let deadline = startedAt + timeoutMs;
  const repaired = new Set<string>();
  let lastUploadedCount = -1;
  let nextProgressLogAt = startedAt;

  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const uploadedCount = await countPinduoduoUploadedVideos(page, files);

    const now = Date.now();
    if (uploadedCount !== lastUploadedCount || now >= nextProgressLogAt) {
      onProgress?.(uploadedCount, files.length, Math.floor((now - startedAt) / 1_000));
      lastUploadedCount = uploadedCount;
      nextProgressLogAt = now + VIDEO_UPLOAD_PROGRESS_LOG_INTERVAL_MS;
    }
    if (uploadedCount === files.length) {
      return { rejected: false, reasons: [], failedFiles: [] };
    }

    const platformFailure = await readPlatformUploadFailure(page, files);
    if (platformFailure.rejected) {
      if (!recovery) return platformFailure;
      let retried = false;
      for (const failure of platformFailure.failedFiles) {
        signal?.throwIfAborted();
          if (repaired.has(failure.file) || !failure.reasons.every(reason =>
            /分辨率/.test(reason) && /1080\s*[pP]|低于|不能/.test(reason)
            || /码率/.test(reason) && /6\s*[mM][bB][pP][sS]|低于|不能|要求/.test(reason)
            || /时长/.test(reason) && /30\s*秒/.test(reason))) continue;
        repaired.add(failure.file);
        recovery.onRetry?.(failure);
        const repairStartedAt = Date.now();
        const replacement = await recovery.prepare(failure.file);
        signal?.throwIfAborted();
        // This input belongs to the existing failed card; the site's handler retains its uid.
        await videoCardLocator(page, basename(failure.file)).locator(VIDEO_UPLOAD_INPUT_SELECTOR).setInputFiles(replacement);
        deadline = Math.max(deadline + Date.now() - repairStartedAt, Date.now() + timeoutMs);
        retried = true;
      }
      if (!retried) return platformFailure;
      continue;
    }
    await page.waitForTimeout(1_000);
  }

  throw new Error(
    `等待视频上传成功数量达标超时：已成功 ${Math.max(0, lastUploadedCount)}/${files.length}，` +
      `等待 ${Math.round(timeoutMs / 60_000)} 分钟`,
  );
}

async function findDramaCheckboxByScrolling(
  page: Page,
  list: Locator,
  dramaTitle: string,
): Promise<Locator | undefined> {
  const deadline = Date.now() + EXISTING_DRAMA_LOOKUP_TIMEOUT_MS;
  let lastScrollHeight = -1;
  let stableBottomPolls = 0;
  while (Date.now() < deadline) {
    const row = list
      .getByText(dramaTitle, { exact: true })
      .locator('xpath=ancestor::label[@data-testid="beast-core-checkbox"][1]')
      .last();
    if ((await row.count()) > 0) {
      await row.scrollIntoViewIfNeeded();
      return row;
    }

    const scrollState = await list.evaluate((root) => {
      const candidates: HTMLElement[] = [root as HTMLElement];
      let parent = root.parentElement;
      while (parent && candidates.length < 8) {
        candidates.push(parent);
        parent = parent.parentElement;
      }
      const scroller = candidates.find(
        (element) => element.scrollHeight > element.clientHeight + 2,
      );
      if (!scroller) return { atBottom: true, scrollHeight: 0 };
      // Keep a small overlap between viewports so virtualized rows cannot be
      // skipped while still moving through long lists quickly.
      const step = Math.max(240, Math.floor(scroller.clientHeight * 0.9));
      scroller.scrollTop = Math.min(scroller.scrollHeight, scroller.scrollTop + step);
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      return {
        atBottom: scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2,
        scrollHeight: scroller.scrollHeight,
      };
    });
    if (scrollState.atBottom && scrollState.scrollHeight === lastScrollHeight) {
      stableBottomPolls += 1;
    } else {
      stableBottomPolls = 0;
    }
    lastScrollHeight = scrollState.scrollHeight;
    if (stableBottomPolls >= DRAMA_LIST_STABLE_BOTTOM_POLLS) return undefined;
    await page.waitForTimeout(
      scrollState.atBottom
        ? DRAMA_LIST_BOTTOM_POLL_INTERVAL_MS
        : DRAMA_LIST_SCROLL_INTERVAL_MS,
    );
  }
  return undefined;
}

async function ensureBeastCheckboxChecked(page: Page, label: Locator, name: string): Promise<void> {
  const input = label.locator('input[type="checkbox"]').first();
  if (await input.isChecked().catch(() => false)) return;

  await input.setChecked(true, { force: true }).catch(async () => {
    await label.locator('[data-testid="beast-core-checkbox-checkIcon"]').first().click({ force: true });
  });
  const deadline = Date.now() + 5_000;
  while (!(await input.isChecked().catch(() => false))) {
    if (Date.now() >= deadline) throw new Error(`PINDUODUO_CHECKBOX_NOT_CHECKED: ${name}`);
    await page.waitForTimeout(100);
  }
}

export async function bindAllUploadedVideosToDrama(
  page: Page,
  firstCard: Locator,
  dramaTitle: string,
): Promise<boolean> {
  await firstCard.getByRole("button", { name: "添加至已有短剧", exact: true }).click();

  const list = page.locator('[data-testid="beast-core-pullToRefresh"]:visible').last();
  await list.waitFor({ state: "visible", timeout: 10_000 });
  const dramaCheckbox = await findDramaCheckboxByScrolling(page, list, dramaTitle);
  if (!dramaCheckbox) {
    const cancelButton = page
      .getByRole("button", { name: "取消添加", exact: true })
      .filter({ visible: true })
      .last();
    await cancelButton.waitFor({ state: "visible", timeout: 10_000 });
    await cancelButton.click({ timeout: 10_000 });
    await list.waitFor({ state: "hidden", timeout: 10_000 });
    return false;
  }
  await ensureBeastCheckboxChecked(page, dramaCheckbox, dramaTitle);

  const applyAllCheckbox = page
    .getByText("将所上传视频全部添加至此短剧", { exact: true })
    .filter({ visible: true })
    .last()
    .locator('xpath=ancestor::label[@data-testid="beast-core-checkbox"][1]');
  await applyAllCheckbox.waitFor({ state: "visible", timeout: 10_000 });
  await ensureBeastCheckboxChecked(page, applyAllCheckbox, "将所上传视频全部添加至此短剧");

  const confirmButton = page
    .getByRole("button", { name: "确认添加", exact: true })
    .filter({ visible: true })
    .last();
  await confirmButton.waitFor({ state: "visible", timeout: 10_000 });
  await confirmButton.click({ timeout: 10_000 });
  await list.waitFor({ state: "hidden", timeout: 10_000 });
  return true;
}

export async function preparePinduoduoDramaCover(resourceRoot: string, dramaTitle: string, outputFile?:string): Promise<string> {
  const posters = await listLocalPosterImages({
    root: resourceRoot,
    resourceName: dramaTitle,
    rootIsResourceDir: true,
    includeAllMatches: true,
  });
  const source = posters[0];
  if (!source) {
    throw new Error(`PINDUODUO_DRAMA_COVER_NOT_FOUND: 新建短剧需要封面，但未找到“${dramaTitle}”的封面素材`);
  }
  const prepared = await prepareCroppedImageVariant({
    inputFile: source.file,
    outputFile: outputFile ?? join(resourceRoot, ".pinduoduo-upload", "cover-3x4.jpg"),
    width: 900,
    height: 1_200,
    jpegQuality: 92,
    maxFileBytes: 5 * 1024 * 1024,
  });
  return prepared.file;
}

async function isPinduoduoCoverUploadComplete(panel: Locator): Promise<boolean> {
  const [completedImageVisible, replaceCoverVisible, loadingVisible] = await Promise.all([
    panel.locator('img[data-retry-status="success"][src^="blob:"]').first().isVisible().catch(() => false),
    panel.getByText("更换封面", { exact: true }).first().isVisible().catch(() => false),
    panel.locator('[data-testid="beast-core-icon-loading"]').first().isVisible().catch(() => false),
  ]);
  return completedImageVisible && replaceCoverVisible && !loadingVisible;
}

export async function createDramaAndBindAllUploadedVideos(
  page: Page,
  firstCard: Locator,
  dramaTitle: string,
  coverFile: string,
  onCoverUploadProgress?: (elapsedSeconds: number, completed: boolean) => void,
  onCreated?: (topic: string) => Promise<void>,
): Promise<string> {
  assertPinduoduoDramaTitle(dramaTitle);
  await firstCard.getByRole("button", { name: "新建短剧", exact: true }).click();
  const titleInput = page
    .getByPlaceholder("请输入短剧的标题", { exact: true })
    .filter({ visible: true })
    .last();
  await titleInput.waitFor({ state: "visible", timeout: 10_000 });
  const panel = titleInput.locator(
    'xpath=ancestor::div[.//button[.//span[normalize-space()="确认创建"]]][1]',
  );
  await titleInput.fill(dramaTitle);
  await titleInput.press("Tab");
  if (await titleInput.inputValue() !== dramaTitle) throw new Error("PINDUODUO_DRAMA_TITLE_MISMATCH: 页面标题与任务剧名不一致");
  await panel
    .locator('input[data-testid="beast-core-upload-input"][type="file"][accept*=".jpg"]')
    .first()
    .setInputFiles(coverFile);

  const coverUploadStartedAt = Date.now();
  let nextProgressLogAt = coverUploadStartedAt;
  while (Date.now() - coverUploadStartedAt < COVER_UPLOAD_TIMEOUT_MS) {
    const uploadCompleted = await isPinduoduoCoverUploadComplete(panel);
    const elapsedSeconds = Math.floor((Date.now() - coverUploadStartedAt) / 1_000);
    if (uploadCompleted) {
      onCoverUploadProgress?.(elapsedSeconds, true);
      break;
    }
    if (Date.now() >= nextProgressLogAt) {
      onCoverUploadProgress?.(elapsedSeconds, false);
      nextProgressLogAt = Date.now() + COVER_UPLOAD_LOG_INTERVAL_MS;
    }
    await page.waitForTimeout(500);
  }

  const coverUploaded = await isPinduoduoCoverUploadComplete(panel);
  if (!coverUploaded) {
    throw new Error("PINDUODUO_DRAMA_COVER_UPLOAD_TIMEOUT: 等待短剧封面上传完成超时（5 分钟）");
  }

  const applyAllCheckbox = panel
    .getByText("将所上传视频全部添加至此短剧", { exact: true })
    .locator('xpath=ancestor::label[@data-testid="beast-core-checkbox"][1]');
  await ensureBeastCheckboxChecked(page, applyAllCheckbox, "将所上传视频全部添加至此短剧");
  const agreementCheckbox = panel
    .getByText("我已阅读并同意", { exact: true })
    .locator('xpath=ancestor::label[@data-testid="beast-core-checkbox"][1]');
  if (await agreementCheckbox.isVisible().catch(() => false)) {
    await ensureBeastCheckboxChecked(page, agreementCheckbox, "我已阅读并同意");
  }

  const confirmButton = panel.getByRole("button", { name: "确认创建", exact: true });
  await confirmButton.waitFor({ state: "visible", timeout: 10_000 });
  return confirmPinduoduoDramaCreation(page, panel, titleInput, dramaTitle, { onCreated });
}

export async function syncApprovedUploadRecords(
  page: Page,
  options: PinduoduoDramaRuntimeOptions,
  repository: PinduoduoUploadStore,
): Promise<{ cleaned: number; synced: number }> {
  const startedAt = Date.now();
  const pages = await collectApprovedShortplayPages(number => fetchApprovedShortplays(page, options, number), options.signal);
  // ID discovery must precede upload filtering: an imported task may already
  // have a topic, or still be under review, in the platform's submitted list.
  await repository.syncSubmittedApplyIds?.(pages.flatMap(result => result.submittedRecords ?? result.records));
  const records = pages.flatMap(result => result.records);
  const createdIds = pages.flatMap(result => result.createdTopicIds);
  const ids = [...records.flatMap(record => record.id === undefined ? [] : [record.id]), ...createdIds];
  if (new Set(ids).size !== ids.length) throw new Error("拼多多审核列表存在重复申报，请重新查询后再同步");
  const retained = new Set(await repository.retainIncompleteCreatedTopics(createdIds));
  const cleaned = await repository.deleteByPlatformApplyIds(createdIds.filter(id => !retained.has(id)));
  await repository.upsertFromApprovedList(records);
  const synced = records.length + retained.size;
  log(options, "info", "runtime", "approved list query timing", { pages: pages.length, synced, elapsedMs: Date.now() - startedAt, concurrency: 3 });
  return { cleaned, synced };
}

export async function downloadPinduoduoFullDrama(options: PinduoduoDramaRuntimeOptions, title: string, count: number, shareText: string, hasCover = false) {
  if (!options.ensureBaiduNetdiskResource) throw Error("未配置百度网盘下载服务");
  return options.ensureBaiduNetdiskResource({
    shareText,
    resourceName: title,
    localEpisodeVideoRoot: options.config?.video?.localEpisodeVideoRoot ?? "",
    episodeCount: count,
    downloadEpisodeVideos: true, downloadAssetMaterials: true, forceAssetDownload: false,
    requireAllDiscoveredAssets: false, requiredPosterImages: hasCover ? 0 : 1,
    posterFallback: { title, summary: "短剧《" + title + "》封面，用于拼多多短剧发布" },
    signal: options.signal,
  });
}

async function processUploadRecord(
  context: BrowserContext,
  options: PinduoduoDramaRuntimeOptions,
  repository: PinduoduoUploadStore,
  record: PinduoduoUploadRecord,
): Promise<boolean> {
  const recordKey = pinduoduoUploadRecordKey(record);
  throwIfRuntimeStopped(options);
  if (!options.config?.creatorUid?.trim()) {
    await repository.markFailed(
      recordKey,
      "OPEN_PAGE",
      "尚未自动识别主播，无法打开发布页",
    );
    log(options, "error", "runtime", "approved shortplay upload skipped: creator UID missing", {
      platformApplyId: record.platformApplyId,
      title: record.title,
    });
    return false;
  }

  let stage: PinduoduoUploadRecordStage = "DOWNLOAD";
  let baiduNetdiskResource: unknown;
  let progress: PinduoduoUploadProgress = {
    title: record.title, phase: "downloading", total: record.episodeCount ?? 0,
    uploaded: Math.min((record.uploadedBatchCount ?? 0) * 50, record.episodeCount ?? 0),
    published: Math.min((record.uploadedBatchCount ?? 0) * 50, record.episodeCount ?? 0),
  };
  const report = (update: Partial<PinduoduoUploadProgress>) => {
    progress = { ...progress, ...update };
    options.onUploadProgress?.(progress);
  };
  try {
    report({});
    throwIfRuntimeStopped(options);
    const shareText = await repository.resolveResource(recordKey);
    if (!shareText.trim()) throw new Error("后端未返回有效的全集网盘链接");
    await repository.markDownloading(recordKey);
    log(options, "info", "runtime", "approved shortplay full resource resolved from backend", {
      platformApplyId: record.platformApplyId,
      title: record.title,
      resourceSource: "BACKEND",
    });
    let downloadPath: string | undefined;
    if (options.ensureBaiduNetdiskResource) {
      const downloadResult = await downloadPinduoduoFullDrama(options,record.title,record.episodeCount ?? 1,shareText);
      baiduNetdiskResource = downloadResult;
      downloadPath = downloadResult.localPath;
    }
    throwIfRuntimeStopped(options);
    await repository.markReady(recordKey);

    const files = downloadPath ? await listVideoFiles(downloadPath) : [];
    if (files.length === 0) {
      await repository.markFailed(recordKey, "DOWNLOAD", "本地下载目录中没有可上传的视频文件");
      log(options, "error", "runtime", "approved shortplay upload skipped: no video files", {
        platformApplyId: record.platformApplyId,
        title: record.title,
        downloadPath,
      });
      return false;
    }
    assertPinduoduoEpisodeFileCount(files, record.episodeCount);

    await repository.markUploading(recordKey);
    const fileBatches = splitPinduoduoVideoFiles(files);
    const plan = await createPinduoduoUploadManifest(files, MAX_FILES_PER_UPLOAD_PAGE,
      (baiduNetdiskResource as { materialFileModifiedTimes?: Record<string, number> } | undefined)?.materialFileModifiedTimes, options.signal);
    const completedBatchCount = await repository.prepareUploadBatches(
      recordKey,
      fileBatches.length,
      plan.manifest,
      { legacyManifest: plan.legacyManifest, batchSize: MAX_FILES_PER_UPLOAD_PAGE,
        verifyLegacy: async checkpoint => {
          log(options, "info", "runtime", "旧版时间指纹不一致，正在只读核对平台已发布剧集；不会清空已发布批次", { title: record.title });
          return reconcilePinduoduoLegacyCheckpoint(context, options.config?.creatorUid?.trim() ?? "", record.title, files, MAX_FILES_PER_UPLOAD_PAGE, checkpoint, options.signal);
        },
      },
    );
    log(options, "info", "runtime", "approved shortplay upload batches prepared", {
      platformApplyId: record.platformApplyId,
      title: record.title,
      fileCount: files.length,
      batchCount: fileBatches.length,
      batchSizes: fileBatches.map((batch) => batch.length),
      completedBatchCount,
    });

    let dramaCreatedInThisRun = false;
    for (let batchIndex = completedBatchCount; batchIndex < fileBatches.length; batchIndex += 1) {
      let uploadPage: Page | undefined;
      let batchSucceeded = false;
      let submittedAt = 0;
      try {
        throwIfRuntimeStopped(options);
        const batchFiles = fileBatches[batchIndex];
        if (!batchFiles) continue;
        const published = fileBatches.slice(0, batchIndex).reduce((sum, batch) => sum + batch.length, 0);
        report({ phase: "uploading", total: files.length, uploaded: published, published, batch: batchIndex + 1, batches: fileBatches.length });
        stage = "OPEN_PAGE";
        uploadPage = await openRecordPage(context, record, options);
        stage = "UPLOAD";
        await preparePinduoduoUploadCards(uploadPage, batchFiles);

        log(options, "info", "runtime", "approved shortplay batch tab started", {
          platformApplyId: record.platformApplyId,
          title: record.title,
          batchIndex: batchIndex + 1,
          batchCount: fileBatches.length,
          fileCount: batchFiles.length,
        });

        throwIfRuntimeStopped(options);
        stage = "VERIFY";
        const uploadVerifyTimeoutMs = pinduoduoUploadVerifyTimeoutMs(options);
        const platformFailure = await waitForPinduoduoVideoUploads(
          uploadPage,
          batchFiles,
          uploadVerifyTimeoutMs,
          (uploadedCount, totalCount, elapsedSeconds) => {
            report({ uploaded: published + uploadedCount });
            log(options, "info", "runtime", "Pinduoduo video upload progress", {
              platformApplyId: record.platformApplyId,
              title: record.title,
              batchIndex: batchIndex + 1,
              batchCount: fileBatches.length,
              uploadedCount,
              totalCount,
              elapsedSeconds,
            });
          },
          options.signal,
          {
            prepare: file => preparePinduoduoResolutionRepair(file, options.signal, message => {
              log(options, "info", "runtime", message, { title: record.title, file: basename(file) });
            }),
            onRetry: failure => log(options, "info", "runtime", "拼多多视频规格检查失败，校验1080P、6Mbps及30秒，单独处理该集后重新上传", {
              title: record.title, file: basename(failure.file), reasons: failure.reasons,
            }),
          },
        ).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`第 ${batchIndex + 1}/${fileBatches.length} 批${message}`, { cause: error });
        });

        if (platformFailure.rejected) {
          const errorMessage = `第 ${batchIndex + 1}/${fileBatches.length} 批视频上传失败${
            platformFailure.reasons.length > 0 ? `：${platformFailure.reasons.join("；")}` : ""
          }`;
          await repository.markRejected(recordKey, errorMessage);
          log(options, "error", "runtime", "approved shortplay batch rejected by platform", {
            platformApplyId: record.platformApplyId,
            title: record.title,
            batchIndex: batchIndex + 1,
            batchCount: fileBatches.length,
            errorMessage,
          });
          return false;
        }

        stage = "BIND";
        report({ phase: "binding" });
        let boundToExistingDrama = await bindAllUploadedVideosToDrama(
          uploadPage,
          firstVideoCardLocator(uploadPage),
          record.title,
        );
        if (!boundToExistingDrama && (completedBatchCount > 0 || dramaCreatedInThisRun)) {
          const lookupDeadline = Date.now() + EXISTING_DRAMA_LOOKUP_TIMEOUT_MS;
          while (!boundToExistingDrama && Date.now() < lookupDeadline) {
            await uploadPage.waitForTimeout(5_000);
            boundToExistingDrama = await bindAllUploadedVideosToDrama(
              uploadPage,
              firstVideoCardLocator(uploadPage),
              record.title,
            );
          }
        }
        if (!boundToExistingDrama) {
          if (completedBatchCount > 0 || dramaCreatedInThisRun) {
            throw new Error(
              `PINDUODUO_EXISTING_DRAMA_NOT_FOUND: 已滚动到底，仍未找到“${record.title}”；为避免重复创建短剧，已取消添加`,
            );
          }
          if (!downloadPath) {
            throw new Error("PINDUODUO_DRAMA_COVER_ROOT_MISSING: 无法定位已下载的封面素材目录");
          }
          const coverFile = await preparePinduoduoDramaCover(downloadPath, record.title);
          const topicId = await createDramaAndBindAllUploadedVideos(
            uploadPage,
            firstVideoCardLocator(uploadPage),
            record.title,
            coverFile,
            (elapsedSeconds, completed) => {
              log(
                options,
                "info",
                "runtime",
                completed
                  ? "Pinduoduo drama cover upload completed"
                  : "Pinduoduo drama cover uploading",
                {
                  platformApplyId: record.platformApplyId,
                  title: record.title,
                  batchIndex: batchIndex + 1,
                  elapsedSeconds,
                  coverFile,
                },
              );
            },
          );
          dramaCreatedInThisRun = true;
          await repository.markDramaCreated?.(recordKey, topicId);
          log(options, "info", "runtime", "created missing Pinduoduo drama and bound batch", {
            platformApplyId: record.platformApplyId,
            title: record.title,
            batchIndex: batchIndex + 1,
            coverFile,
          });
        }

        stage = "PUBLISH";
        report({ phase: "publishing" });
        throwIfRuntimeStopped(options);
        await ensureVideoDescriptions(uploadPage, batchFiles);
        throwIfRuntimeStopped(options);
        await repository.markPublishing(recordKey, batchIndex + 1);
        await publishAllUploadedVideos(uploadPage, () => {
          submittedAt = Date.now();
          options.onFinalSubmit?.();
        });
        await uploadPage.waitForTimeout(POST_PUBLISH_SETTLE_MS);
        throwIfRuntimeStopped(options);
        await repository.markUploadBatchPublished(recordKey, batchIndex + 1);
        batchSucceeded = true;
        log(options, "info", "runtime", "approved shortplay batch published", {
          platformApplyId: record.platformApplyId,
          title: record.title,
          batchIndex: batchIndex + 1,
          batchCount: fileBatches.length,
          fileCount: batchFiles.length,
        });
      } finally {
        if (batchSucceeded || runtimeWasStopped(options)) {
          const remaining = submittedAt ? Math.max(0, POST_PUBLISH_SETTLE_MS - (Date.now() - submittedAt)) : 0;
          if (remaining) await new Promise(resolve => setTimeout(resolve, remaining));
          await uploadPage?.close().catch(() => undefined);
        }
      }
    }

    await repository.markUploaded(recordKey);
    log(options, "info", "runtime", "approved shortplay published", {
      platformApplyId: record.platformApplyId,
      title: record.title,
      fileCount: files.length,
      batchCount: fileBatches.length,
    });
    return true;
  } catch (error) {
    if (runtimeWasStopped(options)) {
      await repository.markInterrupted(recordKey);
      log(options, "info", "runtime", "approved shortplay upload interrupted by service stop", {
        platformApplyId: record.platformApplyId,
        title: record.title,
        stage,
      });
      return false;
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    await repository.markFailed(recordKey, stage, withTaskFailureDiagnostics(errorMessage, error, stage));
    log(options, "error", "runtime", "approved shortplay upload failed", {
      platformApplyId: record.platformApplyId,
      title: record.title,
      stage,
      error,
    });
    return false;
  } finally {
    releaseLocalMaterial(baiduNetdiskResource);
    options.onUploadProgress?.(undefined);
  }
}

export async function runApprovedShortplayCycle(
  page: Page,
  context: BrowserContext,
  options: PinduoduoDramaRuntimeOptions,
  queue = new PinduoduoUploadQueue(pinduoduoTaskPollIntervalMs(options)),
): Promise<number> {
  const repository = options.uploadRecords;
  if (!repository) throw new Error("拼多多必须连接后端任务服务，不能使用本地任务数据库");
  throwIfRuntimeStopped(options);
  let uploadOptions: PinduoduoDramaRuntimeOptions | undefined;
  return queue.run({
    signal: options.signal,
    recover: () => repository.recoverInterruptedRecords(),
    read: () => repository.findProcessableRecords(),
    key: pinduoduoUploadRecordKey,
    sync: async () => {
      try {
        await openShortplayManagePage(page, context, options);
        await options.onLoginState?.("logged-in");
        const { cleaned, synced } = await syncApprovedUploadRecords(page, options, repository);
        log(options, "info", "runtime", "approved upload records synced", { cleaned, synced });
      } catch (error) {
        throwIfRuntimeStopped(options);
        log(options, "warn", "runtime", "平台申报列表同步未完成，继续读取后台导入任务", { error });
      }
    },
    process: async record => {
      if (!uploadOptions) {
        await openShortplayManagePage(page, context, options, PINDUODUO_CREATOR_MANAGEMENT_LIST_URL);
        const creator = await resolvePinduoduoCreator(context, options);
        uploadOptions = { ...options, config: { ...options.config, creatorUid: String(creator.anchor_uid) } };
        await options.onLoginState?.("logged-in");
      }
      return processUploadRecord(context, uploadOptions, repository, record);
    },
  });
}
