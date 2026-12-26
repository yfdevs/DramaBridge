import type { BrowserContext, Page } from "playwright";
import path from "node:path";
import { retryableTranscodeEpisode } from "./episode-submit-trace.js";
import {
  cleanupEpisodeUploadFiles,
  ensureVideoMinimumDimensions,
  prepareEpisodeUploadFiles,
  readVideoStreamMetadata,
} from "@dramabridge/media-assets";
import { TENCENT_HUOLONG_DRAMA_ADD_URL } from "../shared/constants.js";
import { prepareTencentHuolongEpisodeCovers } from "../shared/covers.js";
import {
  materialRoot,
  prepareTencentHuolongRequiredMaterials,
  validateEpisodeVideos,
} from "../shared/local-materials.js";
import { log } from "../shared/logger.js";
import { createTencentHuolongEpisodePipeline } from "../shared/video-materials.js";
import { prepareTencentHuolongPublicationMetadata } from "../shared/publication-metadata.js";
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
  progress?: string;
};

export function findFailedEpisodeUploads(rows: EpisodeUploadRowSnapshot[]): FailedEpisodeUpload[] {
  return rows
    .filter(({ statuses }) => statuses.some(status => /上传失败|转码失败/u.test(status)))
    .map(({ episodeNumber, title }) => ({ episodeNumber, title }));
}

async function readEpisodeRows(page: Page): Promise<EpisodeUploadRowSnapshot[]> {
  return page.locator("section[data-g-index]").evaluateAll(elements => elements.map(row => ({
    episodeNumber: row.getAttribute("data-g-index")?.trim() ?? "未知",
    title: row.querySelector<HTMLInputElement>('[data-field-name$=".video_title"] input')?.value.trim() ?? "",
    statuses: [row.querySelector("header")?.textContent?.trim() ?? ""],
    progress: Array.from(row.querySelectorAll('[role="progressbar"],[class*="displayedPercent"]'))
      .map(element => element.getAttribute("aria-valuenow") ?? element.textContent?.trim() ?? "").join("|"),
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
    return { limit, saved, disabled: (element as HTMLInputElement).disabled,
      selectedFiles: (element as HTMLInputElement).files?.length ?? 0 };
  });
}

export function canRetryEmptyEpisodeSelection(error: unknown, rows: EpisodeUploadRowSnapshot[], attempt: number) {
  return error instanceof Error && error.message.startsWith("EPISODE_UPLOAD_SELECTION_EMPTY:")
    && rows.length === 0 && attempt < 2;
}

async function waitForUploadWindow(page: Page, saved: number, deadline: number) {
  const readyDeadline = Math.min(deadline, Date.now() + 30_000);
  let state;
  do {
    state = await readUploadWindow(page);
    if (state.saved != null && state.limit != null) {
      if (state.saved !== saved) throw new Error(`VIDEO_COUNT_MISMATCH: 预期已有${saved}集，上传页显示已有${state.saved}集`);
      if (!Number.isSafeInteger(state.limit) || state.limit < 1) throw new Error(`VIDEO_UPLOAD_CAPACITY: 本页可上传${state.limit}集`);
    }
    if (!state.disabled && state.saved === saved && Number.isSafeInteger(state.limit) && state.limit! > 0) return state;
    await page.waitForTimeout(500);
  } while (Date.now() < readyDeadline);
  throw new Error(`VIDEO_UPLOAD_NOT_READY: 预期已有${saved}集；控件状态=${JSON.stringify(state)}`);
}

async function waitForUploadedRows(page: Page, start: number, end: number, deadline: number, options: TencentHuolongRuntimeOptions) {
  const batchSize = end - start + 1;
  let lastProgress = "";
  let lastLogTime = 0;
  let lastRowCount = 0;
  let lastRowAddedAt = Date.now();
  let sawRows = false;
  let lastUploadState = "";
  let lastUploadProgressAt = Date.now();
  const stallTimeout = Math.max(1, options.episodeUploadStallTimeoutMinutes ?? 15) * 60_000;
  while (Date.now() < deadline) {
    const rows = await readEpisodeRows(page);
    sawRows ||= rows.length > 0;
    const failed = findFailedEpisodeUploads(rows);
    if (failed.length) {
      throw new Error(`EPISODE_UPLOAD_FAILED: ${failed.map(row => `视频${row.episodeNumber}（${row.title}）`).join("、")}`);
    }
    const warnings = await page.getByText(/最多上传\d+个视频，已默认选择前|视频内容重复|请选择码率|请选择分辨率/u)
      .filter({ visible: true }).allInnerTexts();
    if (warnings.length) throw new Error(`EPISODE_UPLOAD_REJECTED: ${warnings.join("；")}`);
    const successful = rows.filter(row => row.statuses.some(status => /上传成功|上传完成/u.test(status)));
    const uploadState = JSON.stringify(rows.map(row => [row.episodeNumber, row.statuses, row.progress]));
    if (uploadState !== lastUploadState) {
      lastUploadState = uploadState;
      lastUploadProgressAt = Date.now();
    } else if (rows.length > 0 && successful.length < batchSize && Date.now() - lastUploadProgressAt >= stallTimeout) {
      throw new Error(`EPISODE_UPLOAD_STALLED: 第${start}～${end}集，连续${Math.round(stallTimeout / 60_000)}分钟上传状态和进度均未变化，已保留页面`);
    }
    const progress = `第${start}～${end}集，已出现${rows.length}/${batchSize}行，上传成功${successful.length}/${batchSize}`;
    if (rows.length !== lastRowCount) {
      lastRowCount = rows.length;
      lastRowAddedAt = Date.now();
    }
    if (rows.length < batchSize && successful.length === rows.length && Date.now() - lastRowAddedAt >= 120_000) {
      throw new Error(`${!sawRows ? "EPISODE_UPLOAD_SELECTION_EMPTY" : "EPISODE_UPLOAD_SELECTION_INCOMPLETE"}: ${progress}`);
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

type EpisodeBatchSource = {
  count: number;
  prepare: (start: number, end: number) => Promise<string[]>;
  nextBatchEnd?: (start: number, maximumEnd: number) => number;
  rebuild?: (episode: number, file: string, signal: AbortSignal) => Promise<string>;
};

export async function uploadTencentHuolongEpisodePages(page: Page, files: string[] | EpisodeBatchSource, options: TencentHuolongRuntimeOptions) {
  const count = Array.isArray(files) ? files.length : files.count;
  const url = new URL(page.url());
  const cid = url.searchParams.get("cid");
  if (!cid || url.pathname !== "/kairos/publish/cid/vid" || url.searchParams.get("batch") !== "1"
    || (url.searchParams.get("video_type") ?? "1") !== "1") throw new Error("TENCENT_HUOLONG_DRAMA_VIDEO_UPLOAD_URL_INVALID");
  let saved = 0;
  const timeout = Math.max(1, options.episodeUploadWaitTimeoutMinutes ?? 120) * 60_000;
  const deadline = Date.now() + timeout;
  let retryFiles: string[] | undefined;
  try {
    while (saved < count) {
      const { saved: pageSaved, limit } = await waitForUploadWindow(page, saved, deadline);
      if (pageSaved !== saved) throw new Error(`VIDEO_COUNT_MISMATCH: 上传页显示已有${pageSaved ?? "未知"}集`);
      if (limit == null || !Number.isSafeInteger(limit) || limit < 1) {
        throw new Error(`VIDEO_UPLOAD_CAPACITY: 本页可上传${limit ?? "未知"}集`);
      }
      // Small streaming batches start sending before a whole page (up to 100
      // episodes) is converted. Existing callers with ready files keep the cap.
      const maximumEnd = Math.min(count, saved + limit);
      const end = retryFiles ? saved + retryFiles.length : Array.isArray(files) ? maximumEnd
        : files.nextBatchEnd?.(saved, maximumEnd) ?? Math.min(maximumEnd, saved + 6);
      if (!Number.isSafeInteger(end) || end <= saved || end > maximumEnd) throw new Error("EPISODE_UPLOAD_BATCH_RANGE_INVALID");
      const batchFiles: string[] = retryFiles ?? (Array.isArray(files) ? files.slice(saved, end) : await files.prepare(saved, end));
      if (batchFiles.length !== end - saved) throw new Error("EPISODE_UPLOAD_BATCH_COUNT_MISMATCH");
      log(options, `[tencent-huolong-drama] 专辑${cid}本页可上传${limit}集，选择第${saved + 1}～${end}集`);
      const batchUrl = page.url();
      for (let attempt = 0; ; attempt++) {
        // Never replace a batch that already contains rows, even if its state is uncertain.
        if ((await readEpisodeRows(page)).length) throw new Error("EPISODE_UPLOAD_EXISTING_ROWS: 已保留页面，禁止覆盖已有视频");
        try {
          if (Date.now() >= deadline) throw new Error("EPISODE_UPLOAD_TIMEOUT: 已超过本次上传时限");
          await page.locator("#VideoUploader-UploadButton").setInputFiles(batchFiles, {
            timeout: Math.min(120_000, Math.max(1, deadline - Date.now())),
          });
          await waitForUploadedRows(page, saved + 1, end, deadline, options);
          break;
        } catch (error) {
          const rows = await readEpisodeRows(page);
          const state = await readUploadWindow(page);
          log(options, `[tencent-huolong-drama] 选文件诊断：cid=${cid}，第${saved + 1}～${end}集，尝试${attempt + 1}，行数=${rows.length}，控件=${JSON.stringify(state)}；${String(error)}`);
          if (!canRetryEmptyEpisodeSelection(error, rows, attempt) || Date.now() >= deadline
            || page.url() !== batchUrl || state.saved !== saved) throw error;
          log(options, `[tencent-huolong-drama] 本批始终未出现视频记录，刷新同一专辑后安全重选（恢复${attempt + 1}/2）`);
          await page.reload({ waitUntil: "domcontentloaded", timeout: Math.min(60_000, Math.max(1, deadline - Date.now())) });
          if (page.url() !== batchUrl) throw new Error("VIDEO_UPLOAD_RETRY_URL_CHANGED: 刷新后页面变化，停止重选", { cause: error });
          const ready = await waitForUploadWindow(page, saved, deadline);
          if (ready.limit == null || ready.limit < end - saved) throw new Error("VIDEO_UPLOAD_RETRY_CAPACITY_CHANGED: 刷新后可上传数量变化", { cause: error });
        }
      }
      try {
        saved = await submitTencentHuolongVideos(page, options, { cid, saved: end, total: count });
        retryFiles = undefined;
      } catch (error) {
        const episode = retryableTranscodeEpisode(page, saved);
        if (!episode || retryFiles || Array.isArray(files) || !files.rebuild
          || page.url() !== batchUrl || Date.now() >= deadline) throw error;
        log(options, `[tencent-huolong-drama] cid=${cid}，腾讯50009：第${episode}集转码失败，详情仍为${saved}/${count}集。从原片重新编码该集，当前未保存批次仅重试一次`);
        const index = episode - saved - 1;
        const replacement = await files.rebuild(episode, batchFiles[index]!, AbortSignal.timeout(Math.max(1, deadline - Date.now())));
        if (page.url() !== batchUrl || Date.now() >= deadline || (await readUploadWindow(page)).saved !== saved) throw error;
        retryFiles = batchFiles.slice();
        retryFiles[index] = replacement;
        await page.reload({ waitUntil: "domcontentloaded", timeout: Math.min(60_000, Math.max(1, deadline - Date.now())) });
        if (page.url() !== batchUrl) throw error;
        continue;
      }
      if (saved < count) await openNextUploadWindow(page, cid, url.origin);
    }
    return cid;
  } catch (error) {
    throw new Error(`TENCENT_HUOLONG_DRAMA_EPISODE_UPLOAD: cid=${cid}，最后核实已保存${saved}/${count}集；${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

async function uploadEpisodeVideos(
  page: Page,
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
  pipeline: Awaited<ReturnType<typeof createTencentHuolongEpisodePipeline>>,
) {
  if (!options.assetDownloadDir) throw new Error("TENCENT_HUOLONG_DRAMA_ASSET_DIR_REQUIRED");
  await validateEpisodeVideos(task, options);
  const preparedBatches: Awaited<ReturnType<typeof prepareEpisodeUploadFiles>>[] = [];
  try {
    if (pipeline.count !== task.playlet.episodeCount) {
      throw new Error(`TENCENT_HUOLONG_DRAMA_EPISODE_COUNT_MISMATCH: expected=${task.playlet.episodeCount} actual=${pipeline.count}`);
    }
    return await uploadTencentHuolongEpisodePages(page, {
      count: pipeline.count,
      nextBatchEnd: (start, end) => pipeline.nextBatchEnd(start, end),
      async rebuild(episode, file, signal) {
        const [original] = await pipeline.batch(episode - 1, episode);
        if (original?.index !== episode) throw new Error(`EPISODE_ORDER_INVALID: 未找到第${episode}集原片`);
        // Upload files are hard links. Encode into a separate directory owned by this batch.
        const outputFile = path.join(path.dirname(file), "retry", path.basename(file, path.extname(file)) + ".mp4");
        const source = await readVideoStreamMetadata(original.sourceFile, signal);
        await ensureVideoMinimumDimensions({
          inputFile: original.sourceFile, outputFile, forceTranscode: true, signal,
          minimumWidth: 1080, minimumHeight: 1080, minimumVideoBitrateKbps: 6300, minimumDurationSeconds: 30,
        });
        const output = await readVideoStreamMetadata(outputFile, signal);
        if (output.durationSeconds > 5400 || Math.abs(output.durationSeconds - source.durationSeconds) > 1) {
          throw new Error(`EPISODE_REBUILD_INVALID: 第${episode}集重新编码后时长异常`);
        }
        return outputFile;
      },
      async prepare(start, end) {
        log(options, `[tencent-huolong-drama] 等待第${start + 1}～${end}集处理，后续集数继续后台处理`);
        const episodes = await pipeline.batch(start, end);
        const prepared = await prepareEpisodeUploadFiles({
          localEpisodeVideoRoot: materialRoot(options), resourceName: task.originalTitle,
          uploadRootDir: options.assetDownloadDir!, uploadBaseName: task.playlet.title, episodes,
        });
        preparedBatches.push(prepared);
        return prepared.files;
      },
    }, options);
  } finally {
    await Promise.all(preparedBatches.map(cleanupEpisodeUploadFiles));
  }
}

export async function runTencentHuolongPublishTask(
  page: Page,
  context: BrowserContext,
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
) {
  await openTencentHuolongAddPage(page, context, options);
  const pipeline = await createTencentHuolongEpisodePipeline(task, options);
  try {
    await prepareTencentHuolongRequiredMaterials(task, options);
    const metadata = await prepareTencentHuolongPublicationMetadata(task, options);
    const covers = await prepareTencentHuolongEpisodeCovers(pipeline.firstEpisodeFile, task, options, metadata.summary);
    await fillTencentHuolongFirstPage(page, task, metadata, covers, options);
    await submitAndOpenVideoStep(page, options);
    const platformDramaId = await uploadEpisodeVideos(page, task, options, pipeline);
    await saveCredentialState(context, options).catch(() => undefined);
    log(options, `[tencent-huolong-drama] 视频已添加并提交：${task.playlet.episodeCount} 集`);
    return { platformDramaId, externalId: platformDramaId };
  } finally {
    await pipeline.dispose();
  }
}
