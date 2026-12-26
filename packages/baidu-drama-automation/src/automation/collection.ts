import { setTimeout as delay } from "node:timers/promises";
import ExcelJS from "exceljs";
import type { APIRequestContext, Page, Response } from "playwright";
import { z } from "zod";
import { BAIDU_DRAMA_CONTENT_URL } from "../shared/constants.js";

export const baiduCollectionOrigin = new URL(BAIDU_DRAMA_CONTENT_URL).origin;
const reportPage = baiduCollectionOrigin + "/builder/rc/playletPlat/detail/comic";
// Larger pageSize values change totalPage, but Baidu still returns at most 20 rows.
const pageSize = 20;
const statusNames = new Map([
  ["publish", "已发布"], ["forbidden", "已下线"], ["rejected", "未通过"],
  ["audit", "审核中"], ["draft", "草稿"],
]);

export class BaiduLoginRequired extends Error {}
class BaiduListRequestError extends Error {}

function payload(stage: string, status: number, body: unknown) {
  const result = z.object({ errno: z.union([z.string(), z.number()]), data: z.unknown().optional() }).safeParse(body);
  if (status === 401 || (result.success && String(result.data.errno) === "20040001")) {
    throw new BaiduLoginRequired(`百度${stage}返回未登录（${status === 401 ? "HTTP 401" : "errno=20040001"}），请重新登录该采集账号`);
  }
  if (status < 200 || status >= 300) throw Error(`百度${stage}失败（HTTP ${status}）`);
  if (!result.success) throw Error(`百度${stage}未返回有效数据，请检查平台页面是否需要验证`);
  const code = String(result.data.errno);
  if (code === "10001402" && stage.startsWith("短剧列表")) throw new BaiduListRequestError(`百度${stage}失败（errno=10001402）`);
  if (code !== "0") throw Error(`百度${stage}失败（errno=${/^-?\d+$/.test(code) ? code : "未知"}）`);
  return result.data.data;
}

type Query = Record<string, string | number>;

// Use the signed-in document when available. Never navigate it, copy a token or replay an export.
async function baiduRequest(api: APIRequestContext, page: Page | undefined, stage: string,
  path: string, params: Query, form = false, timeout = 30_000) {
  const url = baiduCollectionOrigin + path;
  const referer = path.startsWith("/pcui/") ? BAIDU_DRAMA_CONTENT_URL : reportPage;
  if (page) {
    const response = await page.evaluate(async ({ url, referer, form, params, timeout }) => {
      const endpoint = new URL(url);
      if (location.origin !== endpoint.origin) throw Error("页面已切换");
      const values = new URLSearchParams();
      for (const [name, value] of Object.entries(params)) values.set(name, String(value));
      if (!form) endpoint.search = values.toString();
      const result = await fetch(endpoint, {
        method: form ? "POST" : "GET", body: form ? values : undefined, credentials: "same-origin",
        cache: "no-store", referrer: referer, redirect: "error", signal: AbortSignal.timeout(timeout),
      });
      return { status: result.status, body: await result.json().catch(() => null) };
    }, { url, referer, form, params, timeout }).catch(() => {
      throw Error(`百度${stage}请求中断，请保持当前账号窗口打开并检查网络`);
    });
    return payload(stage, response.status, response.body);
  }
  const config = { maxRedirects: 0, timeout, headers: { referer, ...(form ? { origin: baiduCollectionOrigin } : {}) } };
  const response = await (form ? api.post(url, { ...config, form: params }) : api.get(url, { ...config, params }))
    .catch(() => { throw Error(`百度${stage}请求中断，请检查网络`); });
  try {
    return payload(stage, response.ok() ? 200 : response.status(), await response.json().catch(() => null));
  } finally {
    await response.dispose();
  }
}

const articlePage = z.object({
  page: z.object({ currentPage: z.int(), totalCount: z.int().nonnegative(), totalPage: z.int(), pageSize: z.int() }),
  list: z.array(z.object({
    nid: z.string().trim().min(1), title: z.string().trim().min(1), status: z.string().trim().min(1),
    audit_msg: z.string().trim().catch(""),
    unhuman_playlet: z.union([z.literal(0), z.literal(1)]).nullish(),
    video_num: z.int().nonnegative().nullish(),
  })),
});

async function articleList(api: APIRequestContext, currentPage: number, tab?: Page, timeout?: number) {
  return baiduRequest(api, tab, `短剧列表第 ${currentPage} 页`, "/pcui/article/lists",
    { type: "video_set", platform_type: "playlet", is_playlet: 1, currentPage, pageSize, search: "", collection: "" },
    false, timeout);
}

export async function checkBaiduLogin(api: APIRequestContext, tab?: Page) {
  try {
    return articlePage.safeParse(await articleList(api, 1, tab, 3500)).success ? "logged-in" as const : "unknown" as const;
  } catch (error) {
    return error instanceof BaiduLoginRequired ? "login-required" as const : "unknown" as const;
  }
}

export async function keepBaiduAlive(api: APIRequestContext, tab?: Page) {
  try {
    if (!articlePage.safeParse(await articleList(api, 1, tab)).success) throw Error("百度列表未返回有效数据");
  } catch (error) {
    if (!(error instanceof BaiduListRequestError)) throw error;
    return withPortal(api, async page => {
      articlePage.parse(await readPortalPage(page, 1));
      return page.context().cookies();
    });
  }
}

async function readPortalPage(page: Page, index: number) {
  const timeout = 25_000;
  const matches = (response: Response) => {
    const url = new URL(response.url());
    return url.origin === baiduCollectionOrigin && url.pathname === "/pcui/article/lists"
      && url.searchParams.get("platform_type") === "playlet" && url.searchParams.get("type") === "video_set"
      && !url.searchParams.get("search") && !url.searchParams.get("collection")
      && Number(url.searchParams.get("currentPage")) === index;
  };
  const [response] = await Promise.all([
    page.waitForResponse(matches, { timeout }),
    index === 1 ? page.goto(BAIDU_DRAMA_CONTENT_URL, { waitUntil: "domcontentloaded", timeout })
      : page.locator(`li.cheetah-pagination-item-active[title="${index - 1}"]`).waitFor({ timeout }).then(() =>
        // The floating help link sometimes covers the next-page button.
        page.locator('li[title="下一页"][aria-disabled="false"] button').evaluate(button => (button as HTMLButtonElement).click(), undefined, { timeout })),
  ]).catch(() => {
    throw Error(`百度短剧列表第 ${index} 页未加载（原请求 errno=10001402），请在该账号的“我的短剧”检查是否需要登录、验证或开通权限`);
  });
  return payload(`官网“我的短剧”第 ${index} 页`, response.status(), await response.json().catch(() => null));
}

// Only use the account's own unfiltered portal list. Never mix page sizes or replay exports.
async function withPortal<T>(api: APIRequestContext, read: (page: Page) => Promise<T>) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ chromiumSandbox: true, channel: "chromium", headless: true });
  try {
    const page = await browser.newPage({ storageState: await api.storageState(), locale: "zh-CN" });
    return await read(page);
  } finally {
    await browser.close().catch(() => undefined);
  }
}

export async function fetchBaiduDramas(api: APIRequestContext, tab?: Page, progress?: (label: string) => void) {
  try {
    return await readCatalog(index => articleList(api, index, tab), pageSize, progress);
  } catch (error) {
    if (!(error instanceof BaiduListRequestError)) throw error;
    progress?.("切换工作台读取");
    return withPortal(api, page => readCatalog(index => readPortalPage(page, index), undefined, progress));
  }
}

async function readCatalog(read: (page: number) => Promise<unknown>, expectedSize?: number, progress?: (label: string) => void) {
  const dramas = [];
  const ids = new Set<string>();
  let total: number | undefined;
  for (let currentPage = 1; ; currentPage++) {
    progress?.(`剧目第 ${currentPage} 页`);
    const parsed = articlePage.safeParse(await read(currentPage));
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path.join(".") || "data";
      throw new Error(`百度短剧列表格式异常，第 ${currentPage} 页，字段 ${field}`);
    }
    const { page, list } = parsed.data;
    total ??= page.totalCount;
    expectedSize ??= page.pageSize;
    if (expectedSize < 1 || page.currentPage !== currentPage || page.totalCount !== total || page.pageSize !== expectedSize
      || (total > 0 && page.totalPage !== Math.ceil(total / expectedSize))
      || list.length !== Math.min(expectedSize, total - dramas.length)) {
      throw new Error(`百度短剧分页不完整或总数发生变化（第 ${currentPage} 页），请重新采集`);
    }
    for (const item of list) {
      if (ids.has(item.nid)) throw new Error("百度短剧列表出现重复 ID，请重新采集");
      ids.add(item.nid);
      dramas.push({
        seriesId: item.nid, seriesName: item.title, status: item.status,
        ...((item.status === "forbidden" || item.status === "rejected") && item.audit_msg
          ? { failureReason: item.audit_msg } : {}),
        statusName: statusNames.get(item.status) ?? null,
        unhumanPlaylet: item.unhuman_playlet ?? null,
        contentType: item.unhuman_playlet == null ? null : item.unhuman_playlet === 1 ? "漫剧" : "真人短剧",
        totalEpisodeCount: item.video_num ?? null,
      });
    }
    if (dramas.length === total) return dramas;
  }
}

type Playback = { seriesName: string; playCount: number; isPayToFree: boolean; publishDate: string | null; freeDate: string | null };

export async function parseBaiduReport(bytes: Buffer, isPayToFree: boolean): Promise<Playback[]> {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet = book.worksheets[0];
  if (!sheet) throw new Error("百度作品数据缺少工作表");
  // A successful export for an empty category contains one completely blank sheet.
  if (!sheet.actualRowCount) return [];
  const columns = new Map<string, number>();
  sheet.getRow(1).eachCell((cell, index) => columns.set(cell.text.trim(), index));
  const name = columns.get("短剧名称");
  const time = columns.get("时间") ?? columns.get(isPayToFree ? "转免时间" : "发布时间");
  const plays = columns.get("累计获利播放量");
  if (!name || !time || !plays) throw new Error("百度作品数据缺少短剧名称、时间或累计获利播放量");
  const rows: Playback[] = [];
  sheet.eachRow((row, index) => {
    if (index === 1) return;
    const seriesName = row.getCell(name).text.trim();
    const date = row.getCell(time).text.trim() || null;
    const raw = row.getCell(plays).text.trim();
    const playCount = Number(raw.replace(/,/g, ""));
    if (!seriesName || !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(raw) || !Number.isSafeInteger(playCount)) {
      throw new Error("百度作品数据第 " + index + " 行名称或播放量异常");
    }
    rows.push({ seriesName, playCount, isPayToFree, publishDate: isPayToFree ? null : date, freeDate: isPayToFree ? date : null });
  });
  return rows;
}

async function exportReport(api: APIRequestContext, converted: boolean, tab?: Page, progress?: (label: string) => void) {
  const base = "/cms-ui/common/download";
  const label = converted ? "付费转免漫剧" : "免费漫剧";
  progress?.("导出" + label);
  const task = z.object({ id: z.union([z.int().positive(), z.string().regex(/^\d+$/)]) }).parse(
    await baiduRequest(api, tab, label + "创建导出任务", base, {
      business_key: "open_playlet_free_content", nid: "", page_index: 1, page_size: 10,
      is_pay2free_playlet: converted ? 1 : 0, unhuman_playlet: 1,
    }, true),
  );
  const deadline = Date.now() + 120_000;
  progress?.("等待" + label + "报表");
  while (Date.now() < deadline) {
    const result = z.object({ task_status_en: z.string(), result_url: z.string().nullish() }).parse(
      await baiduRequest(api, tab, label + "查询导出进度", base + "_task", { id: task.id }),
    );
    if (result.task_status_en === "completed" && result.result_url) {
      const url = new URL(result.result_url);
      if (url.protocol !== "https:" || !url.hostname.endsWith(".bcebos.com") || url.username || url.password) {
        throw new Error("百度作品数据下载地址异常");
      }
      progress?.("下载" + label + "报表");
      const response = await api.get(url.href, { maxRedirects: 0, timeout: 60_000 })
        .catch(() => { throw Error(`百度${label}下载请求中断，请检查网络`); });
      try {
        const bytes = await response.body();
        if (!response.ok() || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error("百度作品数据下载失败");
        progress?.("解析" + label + "报表");
        return await parseBaiduReport(bytes, converted);
      } finally {
        await response.dispose();
      }
    }
    if (!["in_progress", "pending", "waiting", "queued"].includes(result.task_status_en)) {
      throw new Error("百度作品数据导出失败，请稍后重试");
    }
    await delay(1000);
  }
  throw new Error("百度作品数据导出超时");
}

export async function collectBaidu(api: APIRequestContext, tab?: Page, progress?: (label: string) => void) {
  const dramas = await fetchBaiduDramas(api, tab, progress);
  const regular = await exportReport(api, false, tab, progress);
  const converted = await exportReport(api, true, tab, progress);
  const collectedOn = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  return { dramas, collectedOn, playbacks: [...regular, ...converted] };
}
