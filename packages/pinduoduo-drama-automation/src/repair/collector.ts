import type { BrowserContext, Page, Response } from "playwright";
import { setTimeout as delay } from "node:timers/promises";
import { launchPinduoduoBrowserContext, saveCredentialState } from "../app/browser-session.js";
import { openShortplayManagePage } from "../app/shortplay-manage-page.js";
import { resolvePinduoduoCreator } from "../app/creator-account.js";
import type { PinduoduoDramaRuntimeOptions } from "../shared/types.js";
import { z } from "zod";
import { pinduoduoRepairId, rejectedVideoPageSchema, type PinduoduoRepairVideo, type PinduoduoRepairCatalog } from "./records.js";
import { createRepairCatalog } from "./catalog.js";

const origin = "https://mcn.pinduoduo.com";
const endpoint = "/mms/backbone/mcn/video/query";
export const pinduoduoRepairSubjectSchema = z.object({ success: z.literal(true), result: z.object({ agency_name: z.string().trim().min(1) }) });
type Query = { uid?: string; status?: number; page?: number; pageSize?: number };
function query(response: Response): Query | undefined {
  if (new URL(response.url()).origin !== origin || new URL(response.url()).pathname !== endpoint) return;
  try { return response.request().postDataJSON() as Query; } catch { return; }
}
export type RepairScanOptions = {
  catalog?: PinduoduoRepairCatalog; onCatalog?: (catalog: PinduoduoRepairCatalog) => void;
  startPage: number; maxPages: number; signal: AbortSignal;
  onProgress: (message: string) => void;
  onPage: (videos: PinduoduoRepairVideo[], progress: { page: number; nextPage: number; total: number; creatorUid: string; processedPages: number; plannedPages: number }) => Promise<void>;
};

/** Observe the website's own authenticated reads; never replay signing headers. */
export async function scanPinduoduoRejectedPage(page: Page, creator: { uid: string; name: string }, subjectName: string, options: RepairScanOptions) {
  if (!Number.isSafeInteger(options.startPage) || options.startPage < 1 || !Number.isSafeInteger(options.maxPages) || options.maxPages < 1) throw new Error("无效的采集页数");
  const uid = pinduoduoRepairId.parse(creator.uid);
  let currentPage = 0;
  let target = options.startPage;
  let processed = 0;
  const receive = (expectedPage?: number) => {
    const promise = page.waitForResponse(response => {
      const input = query(response);
      return input?.uid === uid && input.status === 3 && (expectedPage === undefined || input.page === expectedPage);
    }, { timeout: 30000 });
    void promise.catch(() => undefined);
    return promise;
  };
  // The first navigation shows all works. Arm the failure-filter response first.
  let pending = receive(1);
  await page.goto(`${origin}/home/creator/manage?uid=${uid}`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.getByText("未通过", { exact: true }).click({ timeout: 20000 });
  const seen = new Set<string>();
  for (;;) {
    options.signal.throwIfAborted();
    const response = await pending;
    if (!response.ok()) throw new Error(`未通过列表读取失败（HTTP ${response.status()}），请检查登录或稍后重试`);
    const request = query(response)!;
    const { result } = rejectedVideoPageSchema.parse(await response.json());
    const pageSize = request.pageSize;
    if (!Number.isSafeInteger(request.page) || !Number.isSafeInteger(pageSize) || !pageSize || pageSize < 1) throw new Error("平台分页参数异常，已停止采集");
    currentPage = request.page!;
    const fingerprint = `${currentPage}:${result.feeds.map(feed => feed.feedId).join(",")}`;
    if (seen.has(fingerprint)) throw new Error("平台重复返回同一分页，已停止采集");
    seen.add(fingerprint);
    if (!result.feeds.length && result.total > (currentPage - 1) * pageSize) throw new Error("平台返回异常空页，已保留进度，请稍后补查");
    const lastPage = Math.max(1, Math.ceil(result.total / pageSize));
    // A shrinking list can invalidate an old checkpoint. Restart from its beginning.
    if (target > lastPage) target = 1;
    if (currentPage === target || processed > 0) {
      const collectedAt = new Date().toISOString();
      await options.onPage(result.feeds.map(feed => ({ ...feed, creatorUid: uid, subjectName, collectedAt })), {
        page: currentPage, nextPage: currentPage >= lastPage ? 1 : currentPage + 1, total: result.total, creatorUid: uid,
        processedPages: processed + 1, plannedPages: Math.min(options.maxPages, Math.max(1, lastPage - target + 1)),
      });
      processed++;
      options.onProgress(`已采集第 ${currentPage} 页，本批 ${processed} 页，共 ${result.total} 条未通过作品`);
      if (processed >= options.maxPages || currentPage >= lastPage) return;
    }
    await delay(3500, undefined, { signal: options.signal });
    let control;
    if (!processed && target > currentPage + 5) {
      options.onProgress(`正在恢复历史进度：第 ${currentPage} 页 → 第 ${target} 页`);
      control = page.locator('[data-testid="beast-core-pagination-jumpNext"]');
    } else if (!processed && target !== currentPage + 1) {
      control = page.locator('[data-testid="beast-core-pagination"] li').filter({ hasText: new RegExp(`^${target}$`) });
    } else {
      control = page.locator('[data-testid="beast-core-pagination-next"]');
    }
    pending = receive();
    await control.click({ timeout: 15000 });
  }
}

export async function collectPinduoduoRejectedVideos(runtime: PinduoduoDramaRuntimeOptions, options: RepairScanOptions, sharedContext?: BrowserContext) {
  if (!runtime.userDataDir) throw new Error("缺少拼多多账号浏览器目录");
  options.signal.throwIfAborted();
  const context = sharedContext ?? await launchPinduoduoBrowserContext(runtime.userDataDir, runtime);
  let ownedPage: Page | undefined;
  const close = () => sharedContext ? ownedPage?.close().catch(() => undefined) : context.close().catch(() => undefined);
  const abort = () => { void close(); };
  options.signal.addEventListener("abort", abort, { once: true });
  try {
    if (options.signal.aborted) { abort(); options.signal.throwIfAborted(); }
    const page = sharedContext ? await context.newPage() : context.pages()[0] ?? await context.newPage();
    ownedPage = page;
    options.signal.throwIfAborted();
    let resolveSubject!: (name: string) => void;
    const subject = new Promise<string>(resolve => { resolveSubject = resolve; });
    const captureSubject = async (response: Response) => {
      const url = new URL(response.url());
      if (url.origin !== origin || url.pathname !== "/api/cafe/agency/base_info") return;
      try {
        const parsed = pinduoduoRepairSubjectSchema.safeParse(await response.json());
        if (parsed.success) resolveSubject(parsed.data.result.agency_name);
      } catch { /* Ignore login redirects and failed responses, never infer a subject from the creator. */ }
    };
    page.on("response", captureSubject);
    options.onProgress("正在检查账号登录，请在打开的浏览器中完成验证");
    await openShortplayManagePage(page, context, runtime);
    const subjectTimeout = new AbortController();
    let subjectName: string;
    try {
      subjectName = await Promise.race([subject, delay(15000, undefined, { signal: AbortSignal.any([options.signal, subjectTimeout.signal]) }).then(() => { throw new Error("未能读取归属主体，请刷新机构首页后重试采集"); })]);
    } finally { subjectTimeout.abort(); page.off("response", captureSubject); }
    const creator = await resolvePinduoduoCreator(context, runtime);
    await saveCredentialState(context, runtime);
    options.onProgress(`正在采集 ${creator.anchor_name} 的未通过作品`);
    const catalog = createRepairCatalog(context, String(creator.anchor_uid), options);
    try {
      await scanPinduoduoRejectedPage(page, { uid: String(creator.anchor_uid), name: creator.anchor_name }, subjectName, {
        ...options, onPage: async (videos, progress) => {
          const enriched: PinduoduoRepairVideo[] = [];
          for (const video of videos) enriched.push({ ...video, ...await catalog.match(video.desc || video.title || "") });
          await options.onPage(enriched, progress);
        },
      });
    } finally { await catalog.close(); }
  } finally {
    options.signal.removeEventListener("abort", abort);
    await close();
  }
}
