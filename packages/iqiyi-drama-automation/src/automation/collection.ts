import ExcelJS from "exceljs";
import type { APIRequestContext } from "playwright";
import { z } from "zod";

export const iqiyiExportOrigin = "https://mp-api.iqiyi.com";
const creator = "https://creator.iqiyi.com";

// The creator portal sends a 3650-day window with dateType=8 for 累计.
export function cumulativeParams(now: Date) {
  const day = (ago: number) => new Date(now.getTime() + 8 * 3600000 - ago * 86400000).toISOString().slice(0, 10);
  return { pgcType: "manju", dateType: 8, startDate: day(3650), endDate: day(1) };
}

async function rows<T>(bytes: Buffer, required: string[], convert: (get: (column: string) => string) => T) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet = book.worksheets[0];
  if (!sheet) throw new Error("爱奇艺导出文件缺少工作表");
  const columns = new Map<string, number>();
  sheet.getRow(1).eachCell((cell, index) => columns.set(cell.text.trim(), index));
  for (const name of required) {
    if (!columns.has(name)) throw new Error("爱奇艺导出缺少列 " + name);
  }
  const result: T[] = [];
  sheet.eachRow((row, index) => {
    if (index === 1) return;
    const get = (name: string) => {
      const column = columns.get(name);
      return column ? row.getCell(column).text.trim() : "";
    };
    for (const name of required) {
      if (!get(name)) throw new Error("爱奇艺导出第 " + index + " 行缺少" + name);
    }
    result.push(convert(get));
  });
  return result;
}

function count(value: string) {
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value)) throw new Error("爱奇艺累计报表数量格式异常");
  const number = Number(value.replace(/,/g, ""));
  if (!Number.isSafeInteger(number)) throw new Error("爱奇艺累计报表数量超出安全范围");
  return number;
}

export function parseComicProjects(bytes: Buffer) {
  return rows(bytes, ["项目id", "项目标题", "项目状态"], get => ({
    projectId: get("项目id"), seriesName: get("项目标题"), seriesId: get("ID") || null,
    contentType: "漫剧", projectStatusName: get("项目状态"), tags: get("标签") || null,
    chargeType: get("chargeType") || null, paymentStatus: get("付费状态") || null,
    releaseType: get("上线类型") || null, canSwitchToFree: get("是否可以转免") || null,
    earliestFreeTime: get("最早可转免时间") || null, submitTime: get("提交时间") || null,
    firstOnlineTime: get("首次上线时间") || null,
  }));
}

export function parseComicPlaybacks(bytes: Buffer) {
  return rows(bytes, ["合集名称", "播放量", "展现量", "评论量", "点赞量"], get => ({
    seriesName: get("合集名称"), playCount: count(get("播放量")), impressionCount: count(get("展现量")),
    commentCount: count(get("评论量")), likeCount: count(get("点赞量")),
  }));
}

const projectPage = z.object({
  code: z.literal(0),
  data: z.object({
    pageNo: z.int().positive(), pageSize: z.int().positive(), total: z.int().nonnegative(),
    list: z.array(z.object({
      id: z.union([z.int().positive(), z.string().regex(/^\d+$/)]).transform(String),
      offlineReason: z.string().trim().catch(""),
      projectStatus: z.int(), bossStatus: z.int().nullish(), onlineType: z.int().nullish(),
      canChargeFree: z.int().nullish(),
    })),
  }),
});

export async function keepIqiyiAlive(api: APIRequestContext) {
  const response = await api.get(iqiyiExportOrigin + "/mp/comic-play/api/1.0/project/listNew", {
    params: { pageNo: 1, pageSize: 1 }, headers: { origin: creator, referer: creator + "/manage/comicPlay/album?pageNo=1" },
    maxRedirects: 0, timeout: 30_000,
  });
  try {
    projectPage.parse(response.ok() && await response.json());
  } finally {
    await response.dispose();
  }
}

// Excel carries labels. Only listNew supplies authoritative per-project codes.
async function withProjectCodes(api: APIRequestContext, projects: Awaited<ReturnType<typeof parseComicProjects>>, progress?: (label: string) => void) {
  type Project = z.infer<typeof projectPage>["data"]["list"][number];
  const codes = new Map<string, Omit<Project, "id" | "offlineReason"> & { failureReason?: string }>();
  const projectPath = "/manage/comicPlay/album?pageNo=1";
  for (let pageNo = 1; ; pageNo++) {
    progress?.(`核对项目第 ${pageNo} 页`);
    const response = await api.get(iqiyiExportOrigin + "/mp/comic-play/api/1.0/project/listNew", {
      params: { pageNo, pageSize: 2500 }, headers: { origin: creator, referer: creator + projectPath },
      maxRedirects: 0, timeout: 120_000,
    });
    try {
      const result = projectPage.safeParse(response.ok() && await response.json().catch(() => null));
      if (!result.success) throw new Error("爱奇艺项目状态查询失败，请检查登录状态和列表字段");
      const page = result.data.data;
      if (page.pageNo !== pageNo || page.total !== projects.length ||
        page.list.length !== Math.min(page.pageSize, page.total - codes.size)) {
        throw new Error("爱奇艺项目列表与导出数量不一致，请重新采集");
      }
      for (const { id, offlineReason, ...values } of page.list) {
        if (codes.has(id)) throw new Error("爱奇艺列表项目 ID 重复");
        // 上线及待上线项目也可能保留旧的 offlineReason。
        codes.set(id, [3, 4, 10].includes(values.projectStatus) && offlineReason
          ? { ...values, failureReason: offlineReason } : values);
      }
      if (codes.size === page.total) break;
    } finally {
      await response.dispose();
    }
  }
  return projects.map(project => {
    const values = codes.get(project.projectId);
    if (!values) throw new Error("爱奇艺导出项目与列表 ID 不一致，请重新采集");
    codes.delete(project.projectId);
    return { ...project, ...values };
  });
}

export async function collectIqiyi(api: APIRequestContext, now = new Date(), progress?: (label: string) => void) {
  async function download(path: string, params: Record<string, string | number>, referer: string) {
    const response = await api.get(iqiyiExportOrigin + "/mp/" + path, {
      params, headers: { origin: creator, referer: creator + referer }, maxRedirects: 0, timeout: 120_000,
    });
    try {
      const bytes = await response.body();
      if (!response.ok() || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
        throw new Error("爱奇艺漫剧导出失败（HTTP " + response.status() + "），请检查登录状态和导出权限");
      }
      return bytes;
    } finally {
      await response.dispose();
    }
  }
  const params = cumulativeParams(now);
  progress?.("导出项目列表");
  const list = await download("comic-play/api/1.0/project/list/exportNew",
    { projectStatus: "", pageNo: 1, pageSize: 1 }, "/manage/comicPlay/album?pageNo=1");
  progress?.("解析项目列表");
  const projects = await parseComicProjects(list);
  const dramas = await withProjectCodes(api, projects, progress);
  progress?.("导出播放量");
  const report = await download("video-stat/api/1.0/albumStat/listExport", params, "/stat?tab=manju");
  progress?.("解析播放量");
  const playbacks = await parseComicPlaybacks(report);
  return { dramas, playbacks, asOfDate: params.endDate };
}
