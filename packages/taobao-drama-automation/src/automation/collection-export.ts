import { setTimeout as delay } from "node:timers/promises";
import ExcelJS from "exceljs";
import type { APIRequestContext } from "playwright";
import { z } from "zod";
import { queryAllTaobaoCollections, queryTaobaoCollectionList, requestTaobaoMtop } from "../api/collection-list.js";

const statuses = new Map([[1, "未生效"], [2, "生效中"]]);
const records = new Map([[-1, "备案拒绝"], [0, "未备案"], [1, "备案中"], [2, "已备案"]]);
const audits = new Map([
  [-2, "公域审核不通过"], [-1, "合集违规"], [0, "安全审核中"], [1, "待公域审核"], [2, "公域审核通过"], [3, "公域审核中"],
]);
const id = z.union([z.int().positive(), z.string().regex(/^\d+$/)]);
const infoSchema = z.object({
  recordRejectReason: z.string().trim().catch(""),
  collectionId: id, title: z.string().trim().min(1), type: z.int(),
  contentCount: z.int().nonnegative(), episodeCount: z.int().nonnegative().nullish(),
  status: z.int().nullish(), recordStatus: z.int().nullish(), auditStatus: z.int().nullish(),
});

export function toTaobaoDrama(info: unknown) {
  const item = infoSchema.parse(info);
  const { status = null, recordStatus = null, auditStatus = null } = item;
  return {
    ...(recordStatus === -1 && item.recordRejectReason && item.recordRejectReason !== "审核中"
      ? { failureReason: item.recordRejectReason } : {}),
    seriesId: String(item.collectionId), seriesName: item.title, collectionType: item.type,
    contentCount: item.contentCount, totalEpisodeCount: item.episodeCount ?? null,
    status, statusName: status == null ? null : statuses.get(status) ?? null,
    recordStatus, recordStatusName: recordStatus == null ? null : records.get(recordStatus) ?? null,
    auditStatus, auditStatusName: auditStatus == null ? null : audits.get(auditStatus) ?? null,
    isOnline: status === 2 && recordStatus === 2 && auditStatus === 2,
  };
}

export async function parseTaobaoDetail(bytes: Buffer) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet = book.worksheets[0];
  if (!sheet) throw new Error("淘宝合集详情缺少工作表");
  const columns = new Map<string, number>();
  sheet.getRow(1).eachCell((cell, index) => columns.set(cell.text.trim(), index));
  const required = (label: string) => {
    const index = columns.get(label);
    if (!index) throw new Error("淘宝合集详情缺少列 " + label);
    return index;
  };
  const key = required("合集ID");
  const views = required("合集内容查看次数");
  const stream = required("合集流查看次数");
  const seen = new Set<string>();
  const playbacks: { seriesId: string; playCount: number; collectionConsumePv: number }[] = [];
  sheet.eachRow((row, index) => {
    if (index === 1) return;
    const cell = row.getCell(key);
    const seriesId = cell.text.trim();
    if (!/^\d+$/.test(seriesId) || (typeof cell.value === "number" && !Number.isSafeInteger(cell.value)) || seen.has(seriesId)) {
      throw new Error("淘宝合集详情 ID 异常或重复，行号 " + index);
    }
    seen.add(seriesId);
    const count = (column: number) => {
      const value = row.getCell(column).text.trim();
      const n = Number(value.replace(/,/g, ""));
      if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value) || !Number.isSafeInteger(n)) {
        throw new Error("淘宝合集详情查看次数异常，行号 " + index);
      }
      return n;
    };
    playbacks.push({ seriesId, playCount: count(views), collectionConsumePv: count(stream) });
  });
  return playbacks;
}

const metaSchema = z.object({
  timeRanges: z.array(z.object({ timeRangeType: z.string(), timeRangeEnd: z.string() })),
});
const taskSchema = z.object({ taskId: id });
const progressSchema = taskSchema.extend({ status: z.int(), fileUrl: z.string().nullish() });

async function exportDetails(api: APIRequestContext, days: 1 | 7, progress?: (label: string) => void) {
  async function call(name: string, args: Record<string, unknown>) {
    const data = await requestTaobaoMtop(api, "mtop.taobao.guangguang.creator." + name, "1.0", { source: "guanghe", ...args });
    return z.object({ success: z.literal(true), model: z.unknown() }).parse(data).model;
  }
  const scene = "collectionDetail";
  progress?.("核对统计日期");
  const meta = metaSchema.parse(await call("gateway.oneservice.meta.data", { scene }));
  const type = String(days);
  const ds = meta.timeRanges.find(range => range.timeRangeType === type)?.timeRangeEnd;
  if (!ds || !/^\d{8}$/.test(ds)) throw new Error("淘宝未返回所选统计周期的截止日");
  const endDate = ds.slice(0, 4) + "-" + ds.slice(4, 6) + "-" + ds.slice(6);
  const end = Date.parse(endDate);
  if (!Number.isFinite(end) || new Date(end).toISOString().slice(0, 10) !== endDate) throw new Error("淘宝统计截止日无效");
  const startDate = new Date(end - (days - 1) * 86400000).toISOString().slice(0, 10);
  // Taobao exports the current page and all following pages. Always start at 1.
  progress?.("导出合集详情");
  const { taskId } = taskSchema.parse(await call("download.task.create", {
    scene: "collection_detail",
    params: JSON.stringify({
      source: "guanghe", pageNo: 1, pageSize: 5, scene,
      conditions: JSON.stringify({ ds, biz_line: "all", cycle_code: type + "d" }),
      timeRangeTypeStr: type, orderByList: "consumePv:absolute:desc,collectionId:absolute:desc",
    }),
  }));
  const deadline = Date.now() + 120_000;
  progress?.("等待合集报表");
  while (Date.now() < deadline) {
    const task = progressSchema.parse(await call("download.task.status", { taskId }));
    if (String(task.taskId) !== String(taskId)) throw new Error("淘宝合集导出任务 ID 不一致");
    if (task.status === 1 || task.status === 0) {
      await delay(1500);
      continue;
    }
    if (task.status !== 2 || !task.fileUrl) throw new Error("淘宝合集详情导出失败");
    const url = new URL(task.fileUrl);
    if (url.protocol !== "https:" || !/^guangguang-creator\.oss-[a-z0-9-]+\.aliyuncs\.com$/.test(url.hostname)
      || url.username || url.password) throw new Error("淘宝合集详情下载地址异常");
    progress?.("下载合集报表");
    const response = await api.get(url.href, { maxRedirects: 0, timeout: 60_000 })
      .catch(() => { throw new Error("淘宝合集详情下载失败"); });
    try {
      const bytes = await response.body();
      if (!response.ok() || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error("淘宝未返回合集详情 Excel");
      progress?.("解析合集报表");
      return { startDate, endDate, playbacks: await parseTaobaoDetail(bytes) };
    } finally {
      await response.dispose();
    }
  }
  throw new Error("淘宝合集详情导出超时");
}

export async function keepTaobaoAlive(api: APIRequestContext) {
  await queryTaobaoCollectionList(api, { pageSize: 1 });
}

export async function collectTaobao(api: APIRequestContext, days: 1 | 7 = 7, progress?: (label: string) => void) {
  const list = await queryAllTaobaoCollections(api, {}, progress);
  const dramas = list.data.map(row => toTaobaoDrama(row.collectionInfo));
  return { dramas, ...await exportDetails(api, days, progress) };
}
