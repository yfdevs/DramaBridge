import { Readable } from "node:stream";
import ExcelJS from "exceljs";
import type { APIRequestContext } from "playwright";
import { z } from "zod";

export const qqCollectionOrigin = "https://aishortdrama.qq.com";
const pageSize = 100;
const count = z.int().nonnegative();
const digits = z.string().regex(/^\d+$/);
const total = z.union([count, digits.transform(Number).pipe(count)]);
const dramaPage = z.object({
  total,
  dramas: z.array(z.object({
    drama_id: digits, title: z.string().trim().min(1), episode_count: count,
    approval_status: z.int(), has_been_visible: z.boolean(), episode_agg_status: z.int(),
    published_episode_count: count, uploaded_episode_count: count, update_status: z.int(),
    failure_reason: z.string().trim().catch(""),
    rejected_episode_count: count.optional().catch(undefined),
    expected_online_time: digits.nullish(),
  })),
});
const ranking = z.object({ total, start_date: z.iso.date(), end_date: z.iso.date() });
const report = z.object({ file_data: z.string().min(1), file_name: z.string().min(1) });
const approval = new Map([[0, "未知"], [1, "审核中"], [2, "已通过"], [3, "已拒绝"], [4, "已下架"], [5, "待上架"], [6, "预约待上线"]]);
const episodes = new Map([[0, "未指定"], [1, "剧集已全部上架"], [2, "剧集审核未通过"], [3, "剧集审核中"],
  [4, "暂无剧集"], [5, "剧集待上架"], [6, "剧集部分已上架"], [7, "剧集已下架"]]);
const updates = new Map([[0, "未知"], [1, "已完结"], [2, "连载中"]]);

export function qqWeek(now = Date.now(), days: 1 | 7 = 7) {
  const date = (days: number) => new Date(now + 8 * 3600000 - days * 86400000).toISOString().slice(0, 10);
  return { startDate: date(days), endDate: date(1) };
}

function mapDrama(row: z.infer<typeof dramaPage>["dramas"][number], now: number) {
  const { approval_status: code, has_been_visible: visible, episode_agg_status: agg } = row;
  const scheduled = Number(row.expected_online_time);
  let displayStatusName = approval.get(code) ?? null;
  if (code === 2) displayStatusName = visible ? "已上线" : "发布中";
  if (code === 6 && scheduled > 0 && scheduled <= now / 1000) displayStatusName = "待上线";
  return {
    seriesId: row.drama_id, seriesName: row.title, totalEpisodeCount: row.episode_count,
    uploadedEpisodeCount: row.uploaded_episode_count, publishedEpisodeCount: row.published_episode_count,
    approvalStatus: code, approvalStatusName: approval.get(code) ?? null, hasBeenVisible: visible,
    expectedOnlineTime: row.expected_online_time ?? null, displayStatusName,
    isOnline: code === 0 || !approval.has(code) ? null : code === 2 && visible,
    episodeAggStatus: agg, episodeAggStatusName: code === 6 && agg === 1 ? "剧集已就绪" : episodes.get(agg) ?? null,
    updateStatus: row.update_status, updateStatusName: updates.get(row.update_status) ?? null,
  };
}

type Post = (path: string, data: object) => Promise<unknown>;

const episodePage = z.object({
  episodes: z.array(z.object({
    episode_index: count, approval_status: z.int(),
    strike_reason: z.string().trim().catch(""), failure_reason: z.string().trim().catch(""),
  })),
});

async function episodeReasons(post: Post, dramaId: string) {
  const { episodes } = episodePage.parse(await post("episode/list", { drama_id: dramaId, page: 1, page_size: 1000 }));
  return episodes.filter(e => e.approval_status === 3 && (e.strike_reason || e.failure_reason))
    .map(e => `第${e.episode_index}集：${e.strike_reason || e.failure_reason}`).join("；");
}

type CollectionLog = {
  note: (event: string, fields: Record<string, number | string>) => void;
  warn: (event: string, fields: Record<string, number | string>) => void;
};

async function readDramas(post: Post, now: number, progress?: (label: string) => void, log?: CollectionLog) {
  const dramas = [];
  const ids = new Set<string>();
  let expected: number | undefined;
  let rejectedCount = 0;
  let missingReasons = 0;
  for (let page = 1; ; page++) {
    progress?.(expected === undefined ? "读取剧目" : `剧目 ${page}/${Math.ceil(expected / pageSize)}`);
    const result = dramaPage.parse(await post("drama/list", { page, page_size: pageSize }));
    expected ??= result.total;
    log?.note("已读取剧目页", { page, rows: result.dramas.length, total: result.total, pages: Math.ceil(expected / pageSize) });
    if (result.total !== expected || result.dramas.length !== Math.min(pageSize, expected - ids.size)) {
      throw new Error("QQ 漫剧分页不完整或总数发生变化，请重新采集");
    }
    for (const row of result.dramas) {
      if (ids.has(row.drama_id)) throw new Error("QQ 漫剧分页返回重复剧目 ID");
      ids.add(row.drama_id);
      const rejected = row.episode_agg_status === 2 || (row.rejected_episode_count ?? 0) > 0;
      if (rejected) {
        rejectedCount++;
        progress?.(`查驳回 ${rejectedCount}`);
      }
      const failureReason = [
        row.approval_status === 3 ? row.failure_reason : "",
        rejected ? await episodeReasons(post, row.drama_id).catch(() => {
          missingReasons++;
          return "";
        }) : "",
      ].filter(Boolean).join("；");
      dramas.push({ ...mapDrama(row, now), ...(failureReason ? { failureReason } : {}) });
    }
    if (ids.size === expected) {
      if (missingReasons) log?.warn("部分驳回详情读取失败，继续采集", { missingReasons, rejectedCount });
      log?.note("剧目列表已核对", { dramaCount: dramas.length, rejectedCount });
      return dramas;
    }
  }
}

export async function parseQqReport(bytes: Buffer, expected: number) {
  const csv = await new ExcelJS.Workbook().csv.read(Readable.from([bytes]), {
    map: (value: string) => value, parserOptions: { ignoreEmpty: true },
  });
  const columns = new Map<string, number>();
  csv.getRow(1).eachCell((cell, index) => columns.set(cell.text.trim(), index));
  const required = ["排名", "剧目ID", "剧名", "有效播放量", "收藏量", "点赞量"];
  if (required.some(key => !columns.has(key))) throw new Error("QQ 漫剧导出 CSV 表头异常");
  const playbacks = [];
  const ids = new Set<string>();
  for (let index = 2; index <= csv.rowCount; index++) {
    const row = csv.getRow(index);
    const value = (key: string) => row.getCell(columns.get(key)!).text.trim();
    const metric = (key: string) => {
      const raw = value(key);
      if (!/^\d+$/.test(raw)) throw new Error("QQ 漫剧导出第 " + index + " 行" + key + "异常");
      return count.parse(Number(raw));
    };
    const seriesId = digits.parse(value("剧目ID"));
    const seriesName = value("剧名");
    if (!seriesName || ids.has(seriesId)) throw new Error("QQ 漫剧报表剧名缺失或 ID 重复");
    ids.add(seriesId);
    playbacks.push({
      seriesId, seriesName, rank: metric("排名"), playCount: metric("有效播放量"),
      favoriteCount: metric("收藏量"), likeCount: metric("点赞量"),
    });
  }
  if (playbacks.length !== expected) throw new Error("QQ 漫剧 CSV 条数与单剧区间表现总数不符");
  return playbacks;
}

async function qqPost(api: APIRequestContext): Promise<Post> {
  const { cookies } = await api.storageState();
  const token = cookies.find(c => c.name === "csrf_token" && ["aishortdrama.qq.com", "qq.com"].includes(c.domain.replace(/^\./, "")))?.value;
  if (!token) throw new Error("请重新登录 QQ 漫剧采集账号");
  return async (path, data) => {
    const response = await api.post(qqCollectionOrigin + "/api/cpplatform/" + path + "/v1", {
      data, maxRedirects: 0, timeout: path === "episode/list" ? 10_000 : 60_000,
      headers: { origin: qqCollectionOrigin, referer: qqCollectionOrigin + "/cpplatform", "x-csrf-token": token },
    });
    try {
      if (!response.ok()) throw new Error("QQ 漫剧请求失败，请检查登录状态（HTTP " + response.status() + "）");
      const result = await response.json().catch(() => null);
      if (!result || (result.code != null && Number(result.code) !== 0)) {
        throw new Error("QQ 漫剧接口未返回有效数据，请检查登录状态与数据权限");
      }
      return result;
    } finally {
      await response.dispose();
    }
  };
}

export async function keepQqAlive(api: APIRequestContext) {
  const post = await qqPost(api);
  dramaPage.parse(await post("drama/list", { page: 1, page_size: 1 }));
}

export async function collectQq(api: APIRequestContext, now = Date.now(), days: 1 | 7 = 7,
  progress?: (label: string) => void, log?: CollectionLog) {
  const { startDate, endDate } = qqWeek(now, days);
  log?.note("播放量统计区间", { startDate, endDate });
  const post = await qqPost(api);
  const dramas = await readDramas(post, now, progress, log);
  const range = { start_date: startDate, end_date: endDate, sort_field: 1, desc: true };
  progress?.("查播放量");
  const info = ranking.parse(await post("playdata/drama_ranking", { ...range, page: 1, page_size: 20 }));
  log?.note("已读取播放量排行", { total: info.total, startDate: info.start_date, endDate: info.end_date });
  if (info.start_date !== startDate || info.end_date !== endDate) throw new Error("QQ 漫剧报表日期与所选统计周期不符");
  progress?.("导出报表");
  const file = report.parse(await post("playdata/drama_ranking/export", range));
  if (!file.file_name.includes(startDate + "_" + endDate)) throw new Error("QQ 漫剧导出文件日期不匹配");
  const bytes = Buffer.from(file.file_data, "base64");
  log?.note("报表下载完成", { reportBytes: bytes.length });
  progress?.("解析报表");
  const playbacks = await parseQqReport(bytes, info.total);
  log?.note("报表条数已核对", { playbackCount: playbacks.length });
  return { startDate, endDate, dramas, playbacks };
}
