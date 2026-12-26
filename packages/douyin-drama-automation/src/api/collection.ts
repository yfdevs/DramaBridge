import { setTimeout as delay } from "node:timers/promises";
import type { APIRequestContext } from "playwright";
import { z } from "zod";
import { createDouyinBookListUrl } from "./book-list.js";

export const douyinCollectionOrigin = "https://www.shortdramas.com";
const root = douyinCollectionOrigin + "/api/playlet/";
const query = "?role_type=3&author_type=1&member_type=1&aid=791322&app_name=novel_produce_platform";
const id = z.string().regex(/^\d+$/);
const count = z.int().nonnegative();
const publication = new Map([[0, "-"], [1, "未发布"], [2, "已发布"], [3, "已下架"]]);
const shell = new Map([[1, "审核中"], [2, "审核通过"], [3, "审核不通过"]]);
const film = new Map([[1, "审核中"], [2, "审核不通过"], [3, "审核通过"]]);
const books = z.object({
  total: count,
  list: z.array(z.object({ id, content: z.object({
    book_name: z.string().trim().min(1), final_chapter_number: count,
    book_rejection_reason: z.string().trim().catch(""),
    on_shelf_rejection_reason: z.string().trim().catch(""),
    verify_detail: z.object({ detail: z.string().trim() }).nullish().catch(null),
    verify_status: z.int(), on_shelf_audit_status: z.int(),
    douyin_publish_status: z.int(), fanqie_publish_status: z.int(),
  }) })),
});
const selection = z.object({ playlet_brief_infos: z.array(z.object({ playlet_id: id })) });
const metricList = z.array(z.object({
  meta: z.object({ key: z.string() }),
  data: z.object({ value: z.unknown() }),
}));
const overview = z.object({ metrics: metricList });
const ranking = z.object({
  total: count, playlet_ranks: z.array(z.object({
    playlet_id: id, playlet_name: z.string().trim().min(1), series_id: id, metrics: metricList,
  })),
});

function online(code: number) {
  return code === 2 ? true : code === 1 || code === 3 ? false : null;
}

async function read(api: APIRequestContext, url: string, data?: object) {
  const headers = {
    "agw-js-conv": "str", "playlet-author-type": "1", "playlet-role-type": "3",
    origin: douyinCollectionOrigin, referer: douyinCollectionOrigin + "/page/copyright/" +
      (!data ? "book-manage?tab=motion_comic" : "playlet_source" in data ? "data-center-fanqie" : "data-center"),
  };
  for (let attempt = 0; ; attempt++) {
    if (attempt) await delay(1000 * attempt);
    const response = await api.fetch(url, {
      method: data ? "POST" : "GET", headers, data, maxRedirects: 0, timeout: 60_000,
    }).catch((error: unknown) => {
      if (attempt < 2 && /Timeout|ETIMEDOUT|ECONNRESET/.test(String(error))) return null;
      throw error;
    });
    if (!response) continue;
    try {
      if (response.ok()) {
        const body = await response.json().catch(() => null);
        if (body?.code === 0 || body?.code === "0") return body.data as unknown;
        throw new Error("短剧平台未返回有效数据，请检查登录状态和数据权限");
      }
      if (attempt >= 2 || response.status() < 500) throw new Error("短剧平台请求失败，HTTP " + response.status());
    } finally {
      await response.dispose();
    }
  }
}

function bookListUrl() {
  const url = new URL(createDouyinBookListUrl(""));
  url.searchParams.set("member_type", "1");
  url.searchParams.set("match", "{}");
  return url;
}

export async function keepDouyinAlive(api: APIRequestContext) {
  const url = bookListUrl();
  url.searchParams.set("page_size", "1");
  books.parse(await read(api, url.href));
}

async function readBooks(api: APIRequestContext, progress?: (label: string) => void) {
  const url = bookListUrl();
  url.searchParams.set("page_size", "50");
  const ids = new Set<string>();
  const dramas = [];
  let expected: number | undefined;
  for (let page = 0; ; page++) {
    progress?.(`剧目第 ${page + 1} 页`);
    url.searchParams.set("page_index", String(page));
    const { list, total } = books.parse(await read(api, url.href));
    expected ??= total;
    if (total !== expected || list.length !== Math.min(50, total - ids.size)) throw new Error("漫剧列表分页不完整");
    for (const { id, content: item } of list) {
      if (ids.has(id)) throw new Error("漫剧列表出现重复 ID");
      ids.add(id);
      const douyinPublishStatus = item.douyin_publish_status;
      const hongguoPublishStatus = item.fanqie_publish_status;
      const reasons = [
        item.verify_status === 3 ? item.book_rejection_reason : "",
        item.on_shelf_audit_status === 2 ? item.on_shelf_rejection_reason : "",
      ].filter(Boolean);
      const failureReason = [...new Set(reasons)].join("；") ||
        ((item.verify_status === 3 || item.on_shelf_audit_status === 2) && item.verify_detail?.detail);
      dramas.push({
        ...(failureReason ? { failureReason } : {}),
        seriesId: id, seriesName: item.book_name, totalEpisodeCount: item.final_chapter_number,
        verifyStatus: item.verify_status, verifyStatusName: shell.get(item.verify_status) ?? null,
        onShelfAuditStatus: item.on_shelf_audit_status, onShelfAuditStatusName: film.get(item.on_shelf_audit_status) ?? null,
        douyinPublishStatus, douyinPublishStatusName: publication.get(douyinPublishStatus) ?? null,
        douyinOnline: online(douyinPublishStatus),
        hongguoPublishStatus, hongguoPublishStatusName: publication.get(hongguoPublishStatus) ?? null,
        hongguoOnline: online(hongguoPublishStatus),
      });
    }
    if (ids.size === total) return dramas;
  }
}

type Source = "douyin" | "hongguo";
const sourceFilter = (source: Source) => source === "hongguo" ? { playlet_source: 1 } : {};

async function selected(api: APIRequestContext, source: Source) {
  const data = await read(api, root + "data_analysis/selected_playlet/list/v1" + query, {
    publish_time: {}, playlet_id_list: [], auth_uid: "", genre: 15, playlet_type: 1,
    ...(source === "douyin" ? { publish_account_aweme_ids: [] } : sourceFilter(source)),
  });
  const ids = selection.parse(data).playlet_brief_infos.map(item => item.playlet_id);
  if (new Set(ids).size !== ids.length) throw new Error("数据中心返回重复的作品 ID");
  return ids;
}

type Metrics = z.infer<typeof metricList>;
function metric(metrics: Metrics, name: string) {
  return metrics.find(item => item.meta.key === name)?.data.value;
}

function plays(metrics: Metrics, name: string) {
  const raw = metric(metrics, name);
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) throw new Error("播放量缺失或格式异常：" + name);
  return count.parse(Number(raw));
}

function shift(date: string, days: number) {
  return new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);
}

function period(endDate: string, days: 1 | 7) {
  const startDate = shift(endDate, 1 - days);
  return { startDate, endDate, timeRange: {
    start_time: startDate.replace(/-/g, ""), end_time: endDate.replace(/-/g, ""), unit: "day",
  } };
}

type Period = ReturnType<typeof period>;

async function summary(api: APIRequestContext, source: Source, ids: string[], range: Period) {
  const raw = await read(api, root + "metric/overview/v1" + query, {
    playlet_ids: ids, data_source: 2, genre: 15, time_range: range.timeRange, ...sourceFilter(source),
  });
  return overview.parse(raw).metrics;
}

function updatedThrough(metrics: Metrics) {
  const date = z.string().regex(/^\d{8}$/).parse(metric(metrics, "date"));
  return z.iso.date().parse(date.slice(0, 4) + "-" + date.slice(4, 6) + "-" + date.slice(6));
}

async function exportRanks(api: APIRequestContext, source: Source, ids: string[], range: Period, progress?: (label: string) => void) {
  const rows = [];
  if (!ids.length) return [];
  const seen = new Set<string>();
  // Equal publication times can move rows across offset pages. Partition by stable
  // work IDs instead, keeping each export request within the platform's 100-row limit.
  for (let index = 0; index < ids.length; index += 100) {
    progress?.(`${source === "hongguo" ? "红果" : "抖音"}排行 ${1 + index / 100}/${Math.ceil(ids.length / 100)}`);
    const batch = ids.slice(index, index + 100);
    const data = await read(api, root + "rank/list/v1" + query, {
      playlet_ids: batch, time_range: range.timeRange, rank: { key: "publish_time", type: "desc" },
      date_source: 2, offset: 0, limit: 100, genre: 15, ...sourceFilter(source),
    });
    const { playlet_ranks, total } = ranking.parse(data);
    if (total !== playlet_ranks.length) throw new Error("数据中心导出不完整");
    for (const row of playlet_ranks) {
      if (!batch.includes(row.playlet_id) || seen.has(row.playlet_id)) throw new Error("导出作品 ID 异常或重复");
      seen.add(row.playlet_id);
      rows.push(row);
    }
  }
  return rows;
}

async function readHongguo(api: APIRequestContext, ids: string[], range: Period, progress?: (label: string) => void) {
  const rows = await exportRanks(api, "hongguo", ids, range, progress);
  const playbacks = [];
  // The Hongguo export contains engagement rates but no view counts. The overview
  // endpoint aggregates its input, so request exactly one work per call.
  for (let i = 0; i < rows.length; i += 3) {
    progress?.(`红果播放 ${i}/${rows.length}`);
    if (i) await delay(320);
    const batch = await Promise.all(rows.slice(i, i + 3).map(async row => {
      const metrics = await summary(api, "hongguo", [row.playlet_id], range);
      return {
        seriesId: row.playlet_id, seriesName: row.playlet_name, playCount: plays(metrics, "server_vv"),
      };
    }));
    playbacks.push(...batch);
  }
  return playbacks;
}

export async function collectDouyin(api: APIRequestContext, days: 1 | 7 = 7, progress?: (label: string) => void) {
  const dramas = await readBooks(api, progress);
  progress?.("读取抖音作品");
  const douyinIds = await selected(api, "douyin");
  progress?.("读取红果作品");
  const hongguoIds = await selected(api, "hongguo");
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const yesterday = shift(today, -1);
  const requested = period(yesterday, days);
  progress?.("核对统计日期");
  const latest = hongguoIds.length ? await summary(api, "hongguo", hongguoIds, requested) : null;
  const available = douyinIds.length ? await summary(api, "douyin", douyinIds, requested) : null;
  const dates = [yesterday];
  if (latest) dates.push(updatedThrough(latest));
  if (available && metric(available, "date")) dates.push(updatedThrough(available));
  const range = period(dates.sort()[0]!, days);
  const { startDate, endDate } = range;
  const hongguo = await readHongguo(api, hongguoIds, range, progress);
  if (latest) {
    progress?.("核对红果播放量");
    const metrics = endDate === yesterday ? latest : await summary(api, "hongguo", hongguoIds, range);
    if (hongguo.reduce((sum, row) => sum + row.playCount, 0) !== plays(metrics, "server_vv")) {
      throw new Error("红果分剧播放量与区间概览不一致，请稍后重新采集");
    }
  }

  const douyin = (await exportRanks(api, "douyin", douyinIds, range, progress)).map(row => ({
    seriesId: row.playlet_id, seriesName: row.playlet_name, douyinAlbumId: row.series_id,
    playCount: plays(row.metrics, "server_vv_all"), periodPlayCount: plays(row.metrics, "server_vv"),
  }));
  // server_vv_all is a live cumulative snapshot, even for historical query dates.
  const collectedAt = new Date().toISOString();
  if (available) {
    progress?.("核对抖音播放量");
    const metrics = endDate === yesterday ? available : await summary(api, "douyin", douyinIds, range);
    if (douyin.reduce((sum, row) => sum + row.periodPlayCount, 0) !== plays(metrics, "server_vv")) {
      throw new Error("抖音分剧新增播放量与区间概览不一致，请稍后重新采集");
    }
  }
  return { dramas, startDate, endDate, collectedAt, douyin, hongguo };
}
