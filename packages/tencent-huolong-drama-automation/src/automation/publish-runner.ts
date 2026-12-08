import type { BrowserContext, Page } from "playwright";
import {
  cleanupEpisodeUploadFiles,
  prepareEpisodeUploadFiles,
} from "@dramabridge/media-assets";
import { TENCENT_HUOLONG_DRAMA_ADD_URL } from "../shared/constants.js";
import { prepareTencentHuolongCovers } from "../shared/covers.js";
import {
  materialRoot,
  prepareTencentHuolongRequiredMaterials,
  sourcePoster,
  validateEpisodeVideos,
} from "../shared/local-materials.js";
import { log } from "../shared/logger.js";
import { prepareTencentHuolongEpisodeVideos } from "../shared/video-materials.js";
import { resolveTencentHuolongCreativeMetadata } from "../shared/subtitle.js";
import type { ClaimedTencentHuolongDramaTask, TencentHuolongRuntimeOptions } from "../shared/types.js";
import { saveCredentialState, waitForLoginIfNeeded } from "./browser-session.js";
import {
  fillTencentHuolongFirstPage,
  submitAndOpenVideoStep,
  submitTencentHuolongVideos,
} from "./form-controls.js";

export async function openTencentHuolongAddPage(page: Page, context: BrowserContext, options: TencentHuolongRuntimeOptions) {
  await page.goto(TENCENT_HUOLONG_DRAMA_ADD_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await waitForLoginIfNeeded(page, context, options);
  if (page.url() !== TENCENT_HUOLONG_DRAMA_ADD_URL) {
    await page.goto(TENCENT_HUOLONG_DRAMA_ADD_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  }
  await page.locator('[data-field-name="user_title"] input').waitFor({ state: "visible", timeout: 60_000 });
}

type FailedEpisodeUpload = {
  episodeNumber: string;
  title: string;
};

type EpisodeUploadRowSnapshot = FailedEpisodeUpload & {
  statuses: string[];
};

export function findFailedEpisodeUploads(rows: EpisodeUploadRowSnapshot[]): FailedEpisodeUpload[] {
  return rows
    .filter(({ statuses }) => statuses.some(status => status.includes("上传失败")))
    .map(({ episodeNumber, title }) => ({ episodeNumber, title }));
}

async function readEpisodeRows(page: Page): Promise<EpisodeUploadRowSnapshot[]> {
  return page.locator("section[data-g-index]").evaluateAll(elements => elements.map(row => ({
    episodeNumber: row.getAttribute("data-g-index")?.trim() ?? "未知",
    title: row.querySelector<HTMLInputElement>('[data-field-name$=".video_title"] input')?.value.trim() ?? "",
    statuses: [row.querySelector("header")?.textContent?.trim() ?? ""],
  })));
}

async function readUploadWindow(page: Page) {
  // The uploader receives both the per-page file cap and the album's persisted
  // episode count after Tencent loads this CID. Read the same values as the UI.
  const input = page.locator("#VideoUploader-UploadButton");
  await input.waitFor({ state: "attached", timeout: 30_000 });
  return input.evaluate(element => {
    type Fiber = {
      return?: Fiber;
      memoizedProps?: { options?: { maxUploadNumber?: number }; value?: { video_num?: number; video_remain_num?: number } };
    };
    const key = Object.keys(element).find(name => name.startsWith("__reactFiber$"));
    let fiber = key ? (element as unknown as Record<string, Fiber>)[key] : undefined;
    let limit: number | undefined;
    let saved: number | undefined;
    while (fiber) {
      const props = fiber.memoizedProps;
      limit ??= props?.options?.maxUploadNumber;
      if (props?.value?.video_remain_num != null) saved ??= props.value.video_num;
      fiber = fiber.return;
    }
    return { limit, saved };
  });
}

async function waitForUploadedRows(page: Page, start: number, end: number, deadline: number, options: TencentHuolongRuntimeOptions) {
  const batchSize = end - start + 1;
  let lastProgress = "";
  let lastLogTime = 0;
  let lastRowCount = 0;
  let lastRowAddedAt = Date.now();
  while (Date.now() < deadline) {
    const rows = await readEpisodeRows(page);
    const failed = findFailedEpisodeUploads(rows);
    if (failed.length) {
      throw new Error(`EPISODE_UPLOAD_FAILED: ${failed.map(row => `视频${row.episodeNumber}（${row.title}）`).join("、")}`);
    }
    const warnings = await page.getByText(/最多上传\d+个视频，已默认选择前|视频内容重复|请选择码率|请选择分辨率/u)
      .filter({ visible: true }).allInnerTexts();
    if (warnings.length) throw new Error(`EPISODE_UPLOAD_REJECTED: ${warnings.join("；")}`);
    const successful = rows.filter(row => row.statuses.some(status => /上传成功|上传完成/u.test(status)));
    const progress = `第${start}～${end}集，已出现${rows.length}/${batchSize}行，上传成功${successful.length}/${batchSize}`;
    if (rows.length !== lastRowCount) {
      lastRowCount = rows.length;
      lastRowAddedAt = Date.now();
    }
    if (rows.length < batchSize && successful.length === rows.length && Date.now() - lastRowAddedAt >= 120_000) {
      throw new Error(`EPISODE_UPLOAD_SELECTION_INCOMPLETE: ${progress}`);
    }
    if (progress !== lastProgress || Date.now() - lastLogTime >= 60_000) {
      log(options, `[tencent-huolong-drama] ${progress}`);
      lastProgress = progress;
      lastLogTime = Date.now();
    }
    if (rows.length > batchSize) throw new Error(`EPISODE_UPLOAD_COUNT_MISMATCH: ${progress}`);
    if (successful.length === batchSize) {
      for (const [index, row] of rows.entries()) {
        const expected = start + index;
        if (Number(row.episodeNumber) !== expected || Number(row.title.match(/第\s*(\d+)\s*集$/u)?.[1]) !== expected) {
          throw new Error(`EPISODE_ORDER_INVALID: 预期第${expected}集，实际视频${row.episodeNumber}（${row.title}）`);
        }
      }
      return;
    }
    await page.waitForTimeout(1_000);
  }
  throw new Error(`EPISODE_UPLOAD_TIMEOUT: ${lastProgress}`);
}

async function openNextUploadWindow(page: Page, cid: string, origin: string) {
  const link = page.getByRole("link", { name: "上传视频", exact: true });
  const href = await link.getAttribute("href", { timeout: 15_000 });
  const next = new URL(href ?? "", page.url());
  if (next.origin !== origin || next.pathname !== "/kairos/publish/cid/vid" || next.searchParams.get("cid") !== cid
    || next.searchParams.get("batch") !== "1" || (next.searchParams.get("video_type") ?? "1") !== "1") {
    throw new Error("VIDEO_UPLOAD_NEXT_LINK_INVALID");
  }
  await link.click({ timeout: 15_000 });
  await page.waitForURL(url => url.origin === origin && url.pathname === "/kairos/publish/cid/vid"
    && url.searchParams.get("cid") === cid && url.searchParams.get("batch") === "1"
    && (url.searchParams.get("video_type") ?? "1") === "1", { timeout: 30_000 });
}

export async function uploadTencentHuolongEpisodePages(page: Page, files: string[], options: TencentHuolongRuntimeOptions) {
  const url = new URL(page.url());
  const cid = url.searchParams.get("cid");
  if (!cid || url.pathname !== "/kairos/publish/cid/vid" || url.searchParams.get("batch") !== "1"
    || (url.searchParams.get("video_type") ?? "1") !== "1") throw new Error("TENCENT_HUOLONG_DRAMA_VIDEO_UPLOAD_URL_INVALID");
  let saved = 0;
  const timeout = Math.max(1, options.episodeUploadWaitTimeoutMinutes ?? 120) * 60_000;
  const deadline = Date.now() + timeout;
  try {
    while (saved < files.length) {
      const { saved: pageSaved, limit } = await readUploadWindow(page);
      if (pageSaved !== saved) throw new Error(`VIDEO_COUNT_MISMATCH: 上传页显示已有${pageSaved ?? "未知"}集`);
      if (limit == null || !Number.isSafeInteger(limit) || limit < 1) {
        throw new Error(`VIDEO_UPLOAD_CAPACITY: 本页可上传${limit ?? "未知"}集`);
      }
      const end = Math.min(files.length, saved + limit);
      log(options, `[tencent-huolong-drama] 专辑${cid}本页可上传${limit}集，选择第${saved + 1}～${end}集`);
      await page.locator("#VideoUploader-UploadButton").setInputFiles(files.slice(saved, end), { timeout: 120_000 });
      await waitForUploadedRows(page, saved + 1, end, deadline, options);
      saved = await submitTencentHuolongVideos(page, options, { cid, saved: end, total: files.length });
      if (saved < files.length) await openNextUploadWindow(page, cid, url.origin);
    }
    return cid;
  } catch (error) {
    throw new Error(`TENCENT_HUOLONG_DRAMA_EPISODE_UPLOAD: cid=${cid}，最后核实已保存${saved}/${files.length}集；${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

async function uploadEpisodeVideos(
  page: Page,
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
  episodes: Awaited<ReturnType<typeof prepareTencentHuolongEpisodeVideos>>,
) {
  if (!options.assetDownloadDir) throw new Error("TENCENT_HUOLONG_DRAMA_ASSET_DIR_REQUIRED");
  await validateEpisodeVideos(task, options);
  const prepared = await prepareEpisodeUploadFiles({
    localEpisodeVideoRoot: materialRoot(options),
    resourceName: task.originalTitle,
    uploadRootDir: options.assetDownloadDir,
    uploadBaseName: task.playlet.title,
    episodes,
  });
  try {
    if (prepared.files.length !== task.playlet.episodeCount) {
      throw new Error(`TENCENT_HUOLONG_DRAMA_EPISODE_COUNT_MISMATCH: expected=${task.playlet.episodeCount} actual=${prepared.files.length}`);
    }
    return await uploadTencentHuolongEpisodePages(page, prepared.files, options);
  } finally {
    await cleanupEpisodeUploadFiles(prepared);
  }
}

export async function runTencentHuolongPublishTask(
  page: Page,
  context: BrowserContext,
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
) {
  await openTencentHuolongAddPage(page, context, options);
  await prepareTencentHuolongRequiredMaterials(task, options);
  const episodes = await prepareTencentHuolongEpisodeVideos(task, options);
  const poster = await sourcePoster(task, options);
  const metadata = await resolveTencentHuolongCreativeMetadata(task.playlet, options);
  const covers = await prepareTencentHuolongCovers(poster, task, options);
  await fillTencentHuolongFirstPage(page, task, metadata.subtitle, metadata.keywords, covers, options, metadata);
  await submitAndOpenVideoStep(page, options);
  const platformDramaId = await uploadEpisodeVideos(page, task, options, episodes);
  await saveCredentialState(context, options).catch(() => undefined);
  log(options, `[tencent-huolong-drama] 视频已添加并提交：${task.playlet.episodeCount} 集`);
  return { platformDramaId, externalId: platformDramaId };
}
