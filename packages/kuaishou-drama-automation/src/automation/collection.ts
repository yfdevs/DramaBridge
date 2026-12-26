import { Readable } from "node:stream";
import ExcelJS from "exceljs";
import type { APIRequestContext } from "playwright";
import { z } from "zod";
import { KUAISHOU_DRAMA_LIST_URL } from "../shared/constants.js";

const dictionary = z.record(z.string(), z.string());
const enumResponse = z.object({
  result: z.literal(1),
  data: z.object({ enumMap: z.object({ seriesStatus: dictionary, seriesAuditStatus: dictionary }) }),
});
type StatusEnums = z.infer<typeof enumResponse>["data"]["enumMap"];

function statusLookup(values: Record<string, string>, field: string) {
  const codes = new Map<string, number>();
  for (const [key, label] of Object.entries(values)) {
    if (!/^[1-9]\d*$/.test(key)) continue; // 0 means all in the filter.
    if (codes.has(label.trim())) throw new Error("快手" + field + "枚举名称重复");
    codes.set(label.trim(), Number(key));
  }
  return (name: string) => {
    const code = codes.get(name);
    if (code === undefined) throw new Error("快手" + field + "未匹配到平台枚举：" + name);
    return code;
  };
}
const fields = [
  "coverUrl", "contentType", "assetCount", "seriesStatus", "seriesAuditStatus", "scheduleOnlineTime",
  "offlineTime", "seriesRevenueList", "seriesPromotionTypeList", "seriesShowSceneList", "creatorName",
  "createTime", "updateTime", "totalEpisodeCount",
];

export function collectionWeek(now = new Date(), days: 1 | 7 = 7) {
  const date = (days: number) => new Date(now.getTime() + 8 * 3600000 - days * 86400000).toISOString().slice(0, 10);
  return { startDate: date(days), endDate: date(1) };
}

function columnReader(sheet: ExcelJS.Worksheet, required: string[]) {
  const columns = new Map<string, number>();
  sheet.getRow(1).eachCell((cell, index) => columns.set(cell.text.trim(), index));
  for (const name of required) {
    if (!columns.has(name)) throw new Error("快手导出缺少列 " + name);
  }
  return (row: ExcelJS.Row, name: string) => row.getCell(columns.get(name)!).text.trim();
}

function count(value: string) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("快手导出数量格式异常");
  return Number(value);
}

export async function parseCollection(list: Buffer, details: Buffer, range: ReturnType<typeof collectionWeek>, enums: StatusEnums) {
  const status = statusLookup(enums.seriesStatus, "上架状态");
  const audit = statusLookup(enums.seriesAuditStatus, "审核状态");
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(list).buffer);
  const sheet = book.worksheets[0];
  if (!sheet) throw new Error("短剧明细没有工作表");
  const read = columnReader(sheet, ["短剧信息", "上架状态", "审核状态", "内容类型", "总集数"]);
  const dramas = [];
  const ids = new Set<string>();
  for (let i = 2; i <= sheet.rowCount; i++) {
    const row = sheet.getRow(i);
    if (!row.hasValues) continue;
    const match = /^([\s\S]+)\r?\nID\s*[:：]\s*(\d+)$/.exec(read(row, "短剧信息"));
    if (!match || !match[1].trim()) throw new Error("短剧信息格式异常，行号 " + i);
    const seriesName = match[1].trim();
    const seriesId = match[2];
    if (ids.has(seriesId)) throw new Error("短剧 ID 重复，行号 " + i);
    ids.add(seriesId);
    const seriesStatusName = read(row, "上架状态");
    const seriesAuditStatusName = read(row, "审核状态");
    dramas.push({
      seriesId, seriesName, seriesStatus: status(seriesStatusName), seriesStatusName,
      seriesAuditStatus: audit(seriesAuditStatusName), seriesAuditStatusName, contentType: read(row, "内容类型"),
      totalEpisodeCount: count(read(row, "总集数")),
    });
  }

  const byName = new Map<string, {
    seriesName: string;
    playCount: number;
    daily: { date: string; playCount: number }[];
  }>();
  const csv = await new ExcelJS.Workbook().csv.read(Readable.from([details]), {
    map: (value: string) => value, parserOptions: { ignoreEmpty: true },
  });
  const value = columnReader(csv, ["日期", "短剧名称", "视频-播放数"]);
  for (let i = 2; i <= csv.rowCount; i++) {
    const row = csv.getRow(i);
    const date = value(row, "日期");
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || date < range.startDate || date > range.endDate
      || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
      throw new Error("内容明细日期异常，行号 " + i);
    }
    const seriesName = value(row, "短剧名称");
    if (!seriesName) throw new Error("内容明细缺少短剧名称，行号 " + i);
    let playback = byName.get(seriesName);
    if (!playback) {
      playback = { seriesName, playCount: 0, daily: [] };
      byName.set(seriesName, playback);
    }
    // Preserve each CSV row, including same-day namesakes, for backend resolution.
    const playCount = count(value(row, "视频-播放数"));
    playback.daily.push({ date, playCount });
    playback.playCount += playCount;
    if (!Number.isSafeInteger(playback.playCount)) throw new Error("播放量合计超出安全范围");
  }
  return { ...range, dramas, playbacks: [...byName.values()] };
}

export async function keepKuaishouAlive(api: APIRequestContext) {
  const response = await api.post("https://kdj.kuaishou.com/rest/ad/native/series/content/query/list", {
    data: { pageQueryParam: { pageIndex: 1, pageSize: 10 } },
    headers: { referer: KUAISHOU_DRAMA_LIST_URL, origin: "https://kdj.kuaishou.com" },
    maxRedirects: 0, timeout: 30_000,
  });
  try {
    z.object({ result: z.literal(1), data: z.object({ data: z.array(z.unknown()) }) })
      .parse(response.ok() && await response.json());
  } finally {
    await response.dispose();
  }
}

async function fetchStatusEnums(api: APIRequestContext) {
  const response = await api.post("https://kdj.kuaishou.com/rest/ad/native/series/enum/suggest", {
    headers: { referer: KUAISHOU_DRAMA_LIST_URL, origin: "https://kdj.kuaishou.com", "content-type": "application/json" },
    maxRedirects: 0, timeout: 30_000,
  });
  try {
    const parsed = enumResponse.safeParse(response.ok() && await response.json().catch(() => null));
    if (!parsed.success) throw new Error("快手状态枚举获取失败，请检查登录状态和数据权限");
    return parsed.data.data.enumMap;
  } finally {
    await response.dispose();
  }
}

const auditReasons = z.object({
  result: z.literal(1),
  data: z.object({
    seriesFailReason: z.object({ failReason: z.string().trim().nullish() }).nullish(),
    episodeFailReasonList: z.array(z.object({
      title: z.string().trim().nullish(), failReason: z.string().trim().nullish(),
    })).nullish(),
  }),
});

async function auditReason(api: APIRequestContext, seriesId: string) {
  const id = Number(seriesId);
  const response = await api.post("https://kdj.kuaishou.com/rest/ad/native/series/content/manage/info/auditFailReason", {
    data: { seriesId: Number.isSafeInteger(id) && String(id) === seriesId ? id : seriesId },
    headers: { referer: KUAISHOU_DRAMA_LIST_URL, origin: "https://kdj.kuaishou.com" },
    maxRedirects: 0, timeout: 10_000,
  });
  try {
    if (!response.ok()) return "";
    const { data } = auditReasons.parse(await response.json());
    const episodes = (data.episodeFailReasonList ?? []).filter(r => r.failReason)
      .map(r => r.title ? r.title + "：" + r.failReason : r.failReason);
    return [data.seriesFailReason?.failReason, ...episodes].filter(Boolean).join("；");
  } finally {
    await response.dispose();
  }
}

export async function collectKuaishou(api: APIRequestContext, now = new Date(), days: 1 | 7 = 7, progress?: (label: string) => void) {
  const range = collectionWeek(now, days);
  progress?.("读取状态字典");
  const enums = await fetchStatusEnums(api);
  async function download(path: string, data: object, referer: string, mime: string) {
    const response = await api.post("https://kdj.kuaishou.com/rest/ad/native/series/" + path, {
      data, headers: { referer, origin: "https://kdj.kuaishou.com" }, timeout: 120_000, maxRedirects: 0,
    });
    try {
      if (!response.ok() || !response.headers()["content-type"]?.includes(mime)) {
        throw new Error("快手导出失败（HTTP " + response.status() + "），请检查采集账号登录状态及导出权限");
      }
      return await response.body();
    } finally {
      await response.dispose();
    }
  }
  progress?.("导出剧目列表");
  const list = await download("list/download/content", {
    query: { pageQueryParam: { pageIndex: 1, pageSize: 10 } }, fields,
  }, KUAISHOU_DRAMA_LIST_URL, "spreadsheetml.sheet");
  progress?.("导出播放量");
  const details = await download("reportdata/ad/downloadSeriesDetails", { source: 1, ...range },
    "https://kdj.kuaishou.com/page/data/core-data", "text/csv");
  progress?.("解析报表");
  const result = await parseCollection(list, details, range, enums);
  const dramas = [];
  for (const row of result.dramas) {
    if (row.seriesAuditStatus === 5) progress?.(`核对驳回 ${dramas.length + 1}/${result.dramas.length}`);
    const failureReason = row.seriesAuditStatus === 5 ? await auditReason(api, row.seriesId).catch(() => "") : "";
    dramas.push(failureReason ? { ...row, failureReason } : row);
  }
  return { ...result, dramas };
}
