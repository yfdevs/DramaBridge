import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import ExcelJS from "exceljs";
import type { APIRequestContext, Page } from "playwright";
import { z } from "zod";

export const huolongOrigin = "https://mp.v.qq.com";
const access = "https://access.v.qq.com";
export const listPath = "/trpc.creator_center.cover_cooperation.CoverManagement/GetList";
const center = "/trpc.creator_center.data_center.DataCenterV2/";
const inbox = "/trpc.creator_center.message_notification.MessagePush/GetInboxList";
const count = z.int().nonnegative();
const status = z.object({ status: z.int(), desc: z.string().nullish() });
const albumPage = z.object({
  pagination: z.object({ total: count, page: count, page_size: count }),
  list: z.array(z.object({
    cid: z.string().trim().min(1), title: z.string().trim().min(1),
    total_episode: count, video_num: count, shelf_status: status, verify_status: status.extend({ desc_datil: z.string().trim().catch("") }),
  })),
});

export async function readHuolongAlbums(read: (page: number) => Promise<unknown>) {
  const dramas = [];
  const ids = new Set<string>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const { list, pagination } = albumPage.parse(await read(page));
    total ??= pagination.total;
    if (pagination.page !== page || pagination.total !== total || pagination.page_size !== 20
      || list.length !== Math.min(20, total - ids.size)) throw new Error("火龙专辑列表分页不完整，请重新采集");
    for (const row of list) {
      if (ids.has(row.cid)) throw new Error("火龙专辑 ID 重复，请重新采集");
      ids.add(row.cid);
      const shelfStatus = row.shelf_status.status;
      dramas.push({
        seriesId: row.cid, seriesName: row.title, totalEpisodeCount: row.total_episode, videoCount: row.video_num,
        shelfStatus, shelfStatusName: row.shelf_status.desc ?? null,
        isOnline: [1, 4, 8, 123128830].includes(shelfStatus) ? shelfStatus === 4 : null,
        ...(row.verify_status.status === 102 && row.verify_status.desc_datil
          ? { failureReason: row.verify_status.desc_datil } : {}),
        verifyStatus: row.verify_status.status, verifyStatusName: row.verify_status.desc ?? null,
      });
    }
    if (ids.size === total) return dramas;
  }
}

export async function parseHuolongReport(bytes: Buffer, expected: number) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet = book.worksheets[0];
  if (!sheet) throw new Error("火龙播放量文件没有工作表");
  const columns = new Map<string, number>();
  sheet.getRow(1).eachCell((cell, index) => columns.set(cell.text.trim(), index));
  const name = columns.get("专辑名称"), time = columns.get("发布时间"), plays = columns.get("专辑播放量");
  if (!name || !time || !plays) throw new Error("火龙播放量文件表头异常");
  const rows: { seriesName: string; publishTime: string | null; playCount: number | null }[] = [];
  sheet.eachRow((row, index) => {
    if (index === 1) return;
    const seriesName = row.getCell(name).text.trim();
    const raw = row.getCell(plays).text.trim();
    const playCount = raw === "" || raw === "-" ? null : Number(raw);
    if (!seriesName || (playCount !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(playCount)))) {
      throw new Error("火龙播放量文件第 " + index + " 行异常");
    }
    rows.push({ seriesName, publishTime: row.getCell(time).text.trim() || null, playCount });
  });
  if (rows.length !== expected) throw new Error("火龙导出条数与专辑数据页不符，请重新采集");
  return rows;
}

const messages = z.object({
  messages: z.array(z.unknown()),
  hasNextPage: z.boolean().optional(),
  pageContext: z.object({ page_condition: z.string() }).optional(),
});
const notification = z.object({ data: z.object({
  appid: z.literal("data_center_download"),
  extData: z.object({ task_id: z.string().min(1), body: z.string() }),
}) });

export async function findHuolongTask(fileName: string, read: (body: object) => Promise<unknown>) {
  let body = {};
  for (let page = 0; page < 5; page++) {
    const result = messages.parse(await read(body));
    for (const message of result.messages) {
      const parsed = notification.safeParse(message);
      if (!parsed.success) continue;
      const ext = parsed.data.data.extData;
      if (ext.body.includes(fileName)) return ext.task_id;
    }
    if (!result.hasNextPage || !result.pageContext?.page_condition) break;
    body = { pageContext: result.pageContext };
  }
  return null;
}

export async function pageRequest(page: Page, route: string, path: string) {
  // A failed script download can leave a logged-in page without its data request.
  // Only reload these read-only pages, before any export task is created.
  for (let attempt = 0; attempt < 2; attempt++) {
    const timeout = attempt === 0 ? 30_000 : 60_000;
    const [request, navigation] = await Promise.allSettled([
      page.waitForRequest(r => r.url().split("?")[0] === access + path, { timeout }),
      page.goto(huolongOrigin + route, { waitUntil: "domcontentloaded", timeout }),
    ]);
    if (request.status === "fulfilled" && navigation.status === "fulfilled") return new URL(request.value.url());
    if (page.isClosed()) throw new Error("火龙浏览器页面已关闭，请重新采集");
  }
  throw new Error("火龙页面未加载数据，请检查网络、账号登录状态和数据权限");
}

export async function requestData(api: APIRequestContext, url: URL, data?: object) {
  const response = await api.fetch(url.href, {
    method: data ? "POST" : "GET", data, maxRedirects: 0, timeout: 30_000,
    headers: { origin: huolongOrigin, referer: huolongOrigin + "/" },
  }).catch(() => { throw new Error("火龙接口请求失败，请检查网络和登录状态"); });
  try {
    if (!response.ok()) throw new Error("火龙接口 HTTP " + response.status());
    const result = await response.json().catch(() => null);
    if ((result?.code ?? result?.ret) !== 0 || (result.ret ?? 0) !== 0) {
      throw new Error("火龙 " + url.pathname.split("/").pop() + " 请求失败，请检查登录状态或稍后重试");
    }
    return result.data as unknown;
  } finally {
    await response.dispose();
  }
}

async function reportFile(api: APIRequestContext, query: () => Promise<unknown>) {
  // The inbox entry lasts days, but the URL itself can expire within seconds.
  for (let attempt = 0; attempt < 2; attempt++) {
    const { url } = z.object({ url: z.string() }).parse(await query());
    const target = new URL(url);
    if (target.origin !== huolongOrigin || target.pathname !== "/file") throw new Error("火龙文件地址异常");
    const response = await api.get(url, { maxRedirects: 0, timeout: 60_000 }).catch(() => null);
    if (!response) continue;
    try {
      const bytes = await response.body();
      if (response.ok() && bytes[0] === 80 && bytes[1] === 75) return bytes;
    } finally {
      await response.dispose();
    }
  }
  throw new Error("火龙未返回有效的 Excel 文件，请稍后重试");
}

export async function launchHuolongBrowser() {
  const { chromium } = await import("playwright");
  // The installer uses --no-shell. Use the bundled full Chromium in headless mode.
  return chromium.launch({ chromiumSandbox: true, channel: "chromium", headless: true });
}

export async function keepHuolongAlive(session: APIRequestContext) {
  const browser = await launchHuolongBrowser();
  try {
    const page = await browser.newPage({ storageState: await session.storageState(), locale: "zh-CN" });
    const url = await pageRequest(page, "/kairos/list", listPath);
    z.object({ list: z.array(z.unknown()) }).parse(await requestData(page.context().request, url));
    return await page.context().cookies();
  } finally {
    await browser.close();
  }
}

export async function collectHuolong(session: APIRequestContext, progress?: (label: string) => void) {
  progress?.("打开专辑管理");
  const browser = await launchHuolongBrowser();
  try {
    const page = await browser.newPage({ storageState: await session.storageState(), locale: "zh-CN" });
    const api = page.context().request;
    // Use the platform's current per-session request parameters, never persist signed URLs.
    const list = await pageRequest(page, "/kairos/list", listPath);
    for (const key of Array.from(list.searchParams.keys())) {
      if (!["g_actk", "g_vstk", "refer", "origin", "cover_type"].includes(key)) list.searchParams.delete(key);
    }
    list.searchParams.set("page_size", "20");
    list.searchParams.set("keyword", "");
    list.searchParams.set("sort_type", "0");
    progress?.("读取专辑统计");
    const analysis = await pageRequest(page, "/kairos/analysis/cid/list", center + "QueryKairosCidDataList");
    analysis.searchParams.set("keyword", "");
    const { pagination } = z.object({ pagination: z.object({ total: count }) }).parse(await requestData(api, analysis));
    const rpc = (path: string, data: object) => {
      const url = new URL(analysis.href);
      url.pathname = path;
      for (const key of ["page", "page_size", "keyword"]) url.searchParams.delete(key);
      if (path === inbox) url.searchParams.delete("origin");
      return requestData(api, url, data);
    };
    const fileName = "专辑列表-" + Date.now() + "-" + randomUUID().slice(0, 8);
    progress?.("导出专辑报表");
    await rpc(center + "Download", {
      template_id: "T_ex0164itr5p36008", query_string: JSON.stringify({ keyword: "" }), is_async: true, file_name: fileName,
    });
    const dramas = await readHuolongAlbums(async index => {
      progress?.(`专辑第 ${index} 页`);
      list.searchParams.set("page", String(index));
      return requestData(api, list);
    });
    const deadline = Date.now() + 10 * 60_000;
    progress?.("等待站内信通知");
    do {
      const task = await findHuolongTask(fileName, data => rpc(inbox, data));
      if (task) {
        progress?.("下载专辑报表");
        const bytes = await reportFile(api, () => rpc(center + "QueryAsyncDownloadUrl", { task_id: task }));
        progress?.("解析专辑报表");
        const playbacks = await parseHuolongReport(bytes, pagination.total);
        return { dramas, playbacks, collectedOn: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10) };
      }
      await delay(15_000);
    } while (Date.now() < deadline);
    throw new Error("等待火龙专辑数据下载通知超时，请稍后重新采集");
  } finally {
    await browser.close();
  }
}
