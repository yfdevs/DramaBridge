import { Readable } from "node:stream";
import ExcelJS from "exceljs";
import type { APIRequestContext } from "playwright";
import { z } from "zod";

export const weiboCollectionOrigin = "https://api-duanju.weibo.com";
const site = "https://duanju.mcn.weibo.com";
const pageSize = 500;
const statuses = new Map([[0, "草稿"], [2, "上线中"], [-1, "审核驳回"], [6, "已上线"], [-2, "已下架"]]);
const id = z.union([z.string().regex(/^\d+$/), z.int().positive()]).transform(String);
const count = z.int().nonnegative();
const albums = z.object({
  total: count, page: z.int().positive(), page_size: z.int().positive(),
  list: z.array(z.object({
    id, cluster_id: id, name: z.string().trim().min(1), status: z.int(), total_num: count,
    pub_uid: id, pub_name: z.string().nullish(), audience_type: z.string().nullish(),
  })),
});
const metadata = z.object({ total: count, end_date: z.iso.date() });

async function request(api: APIRequestContext, path: string, params: Record<string, string | number>) {
  const response = await api.get(weiboCollectionOrigin + path, {
    params, maxRedirects: 0, timeout: path === "/creator/album/info" ? 10_000 : 60_000, headers: { origin: site, referer: site + "/" },
  });
  try {
    if (!response.ok()) throw new Error("微博采集请求失败，请检查登录状态（HTTP " + response.status() + "）");
    return await response.body();
  } finally {
    await response.dispose();
  }
}

function data(bytes: Buffer): unknown {
  let response;
  try { response = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("微博未返回 JSON，请重新登录采集账号"); }
  if (response?.status !== 0) throw new Error("微博采集失败，请检查账号登录状态与数据权限");
  return response.data;
}

const rejection = z.object({
  detail_info: z.object({ id, cluster_id: id, status: z.int(), reject_reason: z.string().trim().catch("") }),
  video_list: z.array(z.object({
    albuminfo_id: id, status: z.int(), index_num: count, reject_reason: z.string().trim().catch(""),
  })).catch([]),
});

async function albumReason(api: APIRequestContext, albumId: string, clusterId: string) {
  const body = data(await request(api, "/creator/album/info", { id: albumId, _t: Date.now() }));
  const { detail_info: info, video_list } = rejection.parse(body);
  if (info.id !== albumId || info.cluster_id !== clusterId || info.status !== -1) return "";
  const reasons = video_list.filter(v => v.albuminfo_id === albumId && v.status === -1 && v.reject_reason)
    .map(v => `第${v.index_num}集：${v.reject_reason}`);
  return [info.reject_reason, ...reasons].filter(Boolean).join("；");
}

export async function keepWeiboAlive(api: APIRequestContext) {
  albums.parse(data(await request(api, "/creator/album/list", {
    pub_uid: "", keyword: "", finished: "", start_date: "", end_date: "", status: "",
    page: 1, page_size: 1, _t: Date.now(),
  })));
}

async function collectAlbums(api: APIRequestContext, progress?: (label: string) => void) {
  const dramas = [];
  const ids = new Set<string>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    progress?.(`合集第 ${page} 页`);
    const result = albums.parse(data(await request(api, "/creator/album/list", {
      pub_uid: "", keyword: "", finished: "", start_date: "", end_date: "", status: "",
      page, page_size: pageSize, _t: Date.now(),
    })));
    total ??= result.total;
    if (result.total !== total || result.page !== page || result.page_size !== pageSize
      || result.list.length !== Math.min(pageSize, total - ids.size)) {
      throw new Error("微博合集分页不完整，请重新采集");
    }
    for (const row of result.list) {
      if (ids.has(row.cluster_id)) throw new Error("微博合集 ID 重复，请重新采集");
      ids.add(row.cluster_id);
      if (row.status === -1) progress?.(`核对驳回 ${ids.size}/${total}`);
      const failureReason = row.status === -1
        ? await albumReason(api, row.id, row.cluster_id).catch(() => "") : "";
      dramas.push({
        ...(failureReason ? { failureReason } : {}),
        seriesId: row.cluster_id, albumId: row.id, seriesName: row.name,
        authorUid: row.pub_uid, authorName: row.pub_name ?? null,
        totalEpisodeCount: row.total_num, audienceType: row.audience_type ?? null,
        status: row.status, statusName: statuses.get(row.status) ?? null,
        isOnline: statuses.has(row.status) ? row.status === 6 : null,
      });
    }
    if (ids.size === total) return dramas;
  }
}

export async function parseWeiboReport(bytes: Buffer, expected: number) {
  const csv = await new ExcelJS.Workbook().csv.read(Readable.from([bytes]), {
    map: (value: string) => value, parserOptions: { ignoreEmpty: true },
  });
  const columns = new Map<string, number>();
  csv.getRow(1).eachCell((cell, index) => columns.set(cell.text.trim(), index));
  const required = ["合集ID", "合集名称", "作者UID", "播放量", "转发数", "评论数", "点赞数"];
  if (required.some(key => !columns.has(key))) throw new Error("微博导出 CSV 表头异常，请检查登录状态");
  const playbacks = [];
  const ids = new Set<string>();
  for (let index = 2; index <= csv.rowCount; index++) {
    const row = csv.getRow(index);
    const value = (key: string) => row.getCell(columns.get(key)!).text.trim();
    // Excel text wrappers keep long IDs intact. Never evaluate spreadsheet formulas.
    const identifier = (key: string) => id.parse(value(key).replace(/^="(\d+)"$/, "$1"));
    const metric = (key: string) => {
      const raw = value(key);
      if (!/^\d+$/.test(raw)) throw new Error("微博导出第 " + index + " 行" + key + "异常");
      return count.parse(Number(raw));
    };
    const seriesId = identifier("合集ID");
    const seriesName = value("合集名称");
    if (!seriesName || ids.has(seriesId)) throw new Error("微博播放量合集名称缺失或 ID 重复");
    ids.add(seriesId);
    playbacks.push({
      seriesId, seriesName, authorUid: identifier("作者UID"), playCount: metric("播放量"),
      repostCount: metric("转发数"), commentCount: metric("评论数"), likeCount: metric("点赞数"),
    });
  }
  if (playbacks.length !== expected) throw new Error("微博导出条数与分剧数据总数不符，请重新采集");
  return playbacks;
}

export async function collectWeibo(api: APIRequestContext, progress?: (label: string) => void) {
  const dramas = await collectAlbums(api, progress);
  progress?.("查询合集播放量");
  const path = "/creator/datacenter/album_list";
  const info = metadata.parse(data(await request(api, path, {
    cluster_id: "", pub_uid: "", start_date: "", end_date: "", page: 1, _t: Date.now(),
  })));
  progress?.("导出播放量");
  const report = await request(api, path, { export: 1 });
  progress?.("解析播放量");
  const playbacks = await parseWeiboReport(report, info.total);
  return { dramas, playbacks, asOfDate: info.end_date };
}
