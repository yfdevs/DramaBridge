import { Readable } from "node:stream";
import ExcelJS from "exceljs";
import type { APIRequestContext } from "playwright";
import { KUAISHOU_DRAMA_LIST_URL } from "../shared/constants.js";

const statuses = ["全部", "已上架", "已下架", "上架中", "下架中", "预约上架", "预约下架"];
const fields = [
  "coverUrl", "contentType", "assetCount", "seriesStatus", "seriesAuditStatus", "scheduleOnlineTime",
  "offlineTime", "seriesRevenueList", "seriesPromotionTypeList", "seriesShowSceneList", "creatorName",
  "createTime", "updateTime", "totalEpisodeCount",
];

export function collectionWeek(now = new Date()) {
  const date = (days: number) => new Date(now.getTime() + 8 * 3600000 - days * 86400000).toISOString().slice(0, 10);
  return { startDate: date(7), endDate: date(1) };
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

export async function parseCollection(list: Buffer, details: Buffer, range: ReturnType<typeof collectionWeek>) {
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
    const seriesStatus = statuses.indexOf(seriesStatusName);
    if (seriesStatus < 1) throw new Error("未知上架状态，行号 " + i + "，" + seriesStatusName);
    dramas.push({
      seriesId, seriesName, seriesStatus, seriesStatusName,
      seriesAuditStatusName: read(row, "审核状态"), contentType: read(row, "内容类型"),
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

export async function collectKuaishou(api: APIRequestContext, now = new Date()) {
  const range = collectionWeek(now);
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
  const list = await download("list/download/content", {
    query: { pageQueryParam: { pageIndex: 1, pageSize: 10 } }, fields,
  }, KUAISHOU_DRAMA_LIST_URL, "spreadsheetml.sheet");
  const details = await download("reportdata/ad/downloadSeriesDetails", { source: 1, ...range },
    "https://kdj.kuaishou.com/page/data/core-data", "text/csv");
  return parseCollection(list, details, range);
}
