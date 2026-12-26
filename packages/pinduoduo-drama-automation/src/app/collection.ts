import { setTimeout as delay } from "node:timers/promises";
import type { APIRequestContext, Page, Response } from "playwright";
import { z } from "zod";
import { PINDUODUO_CREATOR_MANAGEMENT_LIST_URL, PINDUODUO_MCN_ORIGIN } from "../shared/constants.js";
import { parsePinduoduoRead, PinduoduoReadError } from "../shared/read-response.js";

const signedPath = "/api/cafe/anchor/list_signed_anchors";
const identifier = z.union([z.int().positive(), z.string().regex(/^\d+$/)]).transform(String);
const number = z.int().nonnegative();
const signedPage = z.object({ success: z.literal(true), result: z.object({
  page: z.int().positive(), page_size: z.int().positive(), total: number,
  model: z.array(z.object({ anchor_uid: identifier, shortPlayAuthorOrIng: z.boolean().optional() })),
}) });
const topics = z.object({ success: z.literal(true), result: z.object({
  has_more: z.boolean(), total_count: number,
  topic_list: z.array(z.object({
    topic_id: identifier, title: z.string().trim().min(1), status: z.int(),
    reject_tips: z.string().trim().catch(""),
    plan_count: number, feeds_count: number.nullish(), page_context: z.string().nullish(),
  })),
}) });
const statistics = z.object({ success: z.literal(true), result: z.object({
  total: number, list: z.array(z.object({
    topic_id: identifier, title: z.string().trim().min(1), total_view_count: number,
    publish_date: z.string().nullish(), short_play_audit_status: z.int().nullish(),
  })),
}) });
const statusNames = new Map([[0, "待完结"], [1, "审核通过"], [2, "审核失败"], [3, "审核中"]]);

async function post(api: APIRequestContext, path: string, referer: string, data: object) {
  const response = await api.post(PINDUODUO_MCN_ORIGIN + path, {
    data, maxRedirects: 0, timeout: 30_000, headers: { origin: PINDUODUO_MCN_ORIGIN, referer },
  });
  try {
    if (!response.ok()) throw new Error("拼多多请求失败，请检查登录状态（HTTP " + response.status() + "）");
    return await response.json().catch(() => { throw new Error("拼多多未返回数据，请重新登录采集账号"); });
  } finally {
    await response.dispose();
  }
}

async function creatorUids(read: (page: number) => Promise<unknown>, progress?: (label: string) => void) {
  const ids = new Set<string>();
  const creators: string[] = [];
  let total: number | undefined;
  for (let page = 1; ; page++) {
    progress?.(`签约主播第 ${page} 页`);
    const { result } = parsePinduoduoRead(signedPage, await read(page), "读取签约主播");
    total ??= result.total;
    if (result.page !== page || result.total !== total || result.model.length !== Math.min(result.page_size, total - ids.size)) {
      throw new Error("签约主播分页不完整，请重新采集");
    }
    for (const creator of result.model) {
      if (ids.has(creator.anchor_uid)) throw new Error("签约主播 UID 重复");
      ids.add(creator.anchor_uid);
      if (creator.shortPlayAuthorOrIng !== false) creators.push(creator.anchor_uid);
    }
    if (ids.size === total) break;
  }
  if (!creators.length) throw new Error("当前机构没有可采集的短剧主播");
  return creators;
}

async function readSignedPage(page: Page, index: number) {
  const matches = (response: Response) => {
    if (response.url().split("?")[0] !== PINDUODUO_MCN_ORIGIN + signedPath) return false;
    try { return response.request().postDataJSON()?.page === index; } catch { return false; }
  };
  const [response] = await Promise.all([
    page.waitForResponse(matches, { timeout: 30_000 }),
    index === 1 ? page.goto(PINDUODUO_CREATOR_MANAGEMENT_LIST_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
      : page.locator('[title="下一页"], [aria-label="下一页"], [data-testid="beast-core-pagination-next"]').first().click({ timeout: 10_000 }),
  ]);
  return response.json();
}

export async function keepPinduoduoAlive(api: APIRequestContext, executablePath?: string) {
  try {
    const result = await post(api, signedPath, PINDUODUO_CREATOR_MANAGEMENT_LIST_URL, { page: 1, page_size: 10 });
    parsePinduoduoRead(signedPage, result, "读取拼多多签约主播");
  } catch (error) {
    if (!(error instanceof PinduoduoReadError) || error.code !== "1050001") throw error;
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ chromiumSandbox: true, headless: true, ...(executablePath ? { executablePath } : { channel: "chrome" }) });
    try {
      const page = await browser.newPage({ storageState: await api.storageState(), locale: "zh-CN" });
      parsePinduoduoRead(signedPage, await readSignedPage(page, 1), "读取拼多多签约主播");
      return await page.context().cookies();
    } finally {
      await browser.close();
    }
  }
}

// Some accounts return 1050001 for a standalone roster request. Read the management
// page's own response in an isolated, short-lived browser with the same login.
async function resolveCreators(api: APIRequestContext, executablePath?: string, progress?: (label: string) => void) {
  try {
    return await creatorUids(page => post(api, signedPath, PINDUODUO_CREATOR_MANAGEMENT_LIST_URL, { page, page_size: 10 }), progress);
  } catch (error) {
    if (!(error instanceof PinduoduoReadError) || error.code !== "1050001") throw error;
  }
  progress?.("打开主播管理");
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ chromiumSandbox: true, headless: true, ...(executablePath ? { executablePath } : { channel: "chrome" }) });
  try {
    const page = await browser.newPage({ storageState: await api.storageState(), locale: "zh-CN" });
    return await creatorUids(index => readSignedPage(page, index), progress);
  } finally {
    await browser.close();
  }
}

async function readCreatorTopics(api: APIRequestContext, uid: string, onPage: (page: number) => void) {
  const dramas = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let total: number | undefined;
  const referer = PINDUODUO_MCN_ORIGIN + "/home/creator/shortplayManage?uid=" + uid;
  for (;;) {
    onPage(cursors.size + 1);
    const body = await post(api, "/mms/gaia/topic/list", referer, {
      include_status: [0, 3, 1, 2], page_context: cursor, tab_type: 1,
      need_show_offline: false, wait_online: false, anchor_uid: uid,
    });
    const { result } = parsePinduoduoRead(topics, body, "读取拼多多短剧列表");
    total ??= result.total_count;
    if (total !== result.total_count) throw new Error("短剧总数发生变化，请重新采集");
    for (const item of result.topic_list) {
      if (ids.has(item.topic_id)) throw new Error("拼多多短剧列表 ID 重复");
      ids.add(item.topic_id);
      dramas.push({
        anchorUid: uid, seriesId: item.topic_id, seriesName: item.title, status: item.status,
        ...(item.status === 2 && item.reject_tips ? { failureReason: item.reject_tips } : {}),
        statusName: statusNames.get(item.status) ?? null, totalEpisodeCount: item.plan_count,
        updatedEpisodeCount: item.feeds_count ?? null,
      });
    }
    if (!result.has_more) break;
    cursor = result.topic_list[result.topic_list.length - 1]?.page_context ?? null;
    if (!cursor || cursors.has(cursor) || ids.size > total) throw new Error("拼多多短剧分页游标异常");
    cursors.add(cursor);
    await delay(1000);
  }
  if (ids.size !== total) throw new Error("拼多多短剧列表未采集完整");
  return dramas;
}

async function readAgencyStatistics(api: APIRequestContext, progress?: (label: string) => void) {
  const playbacks = [];
  const ids = new Set<string>();
  const referer = PINDUODUO_MCN_ORIGIN + "/home/shortplayData";
  let total: number | undefined;
  for (let page = 1; ; page++) {
    progress?.(`机构播放第 ${page} 页`);
    const body = await post(api, "/mms/gaia/topic/statistic/list", referer, { page, page_size: 100 });
    const { result } = parsePinduoduoRead(statistics, body, "读取拼多多短剧播放量");
    total ??= result.total;
    if (result.total !== total || result.list.length !== Math.min(100, total - ids.size)) {
      throw new Error("拼多多播放量列表分页不完整，请重新采集");
    }
    for (const item of result.list) {
      if (ids.has(item.topic_id)) throw new Error("拼多多播放量列表 ID 重复");
      ids.add(item.topic_id);
      playbacks.push({
        seriesId: item.topic_id, seriesName: item.title, playCount: item.total_view_count,
        publishDate: item.publish_date ?? null, shortPlayAuditStatus: item.short_play_audit_status ?? null,
      });
    }
    if (ids.size === total) return playbacks;
  }
}

export async function collectPinduoduo(api: APIRequestContext, executablePath?: string, progress?: (label: string) => void) {
  const anchorUids = await resolveCreators(api, executablePath, progress);
  const dramas = [];
  for (const [index, uid] of anchorUids.entries()) {
    dramas.push(...await readCreatorTopics(api, uid, page => progress?.(`主播 ${index + 1}/${anchorUids.length} 第${page}页`)));
  }
  // The statistics endpoint is agency-wide. Presence, including zero plays,
  // is evaluated by the backend only after both complete lists are received.
  const playbacks = await readAgencyStatistics(api, progress);
  return { anchorUids, dramas, playbacks, collectedOn: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10) };
}
