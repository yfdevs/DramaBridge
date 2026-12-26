import { setTimeout as delay } from "node:timers/promises";
import type { BrowserContextOptions } from "playwright";
import { z } from "zod";
import { launchHuolongBrowser, listPath, pageRequest, requestData } from "./collection.js";

const album = z.object({
  cid: z.string().min(1), title: z.string().min(1), publish_date_desc: z.string(), video_num: z.int().nonnegative(),
  shelf_status: z.object({ status: z.literal(1), desc: z.string().min(1) }),
  verify_status: z.object({ status: z.literal(102), desc: z.string(), desc_datil: z.string().nullish() }),
});
const pageSchema = z.object({
  list: z.array(album),
  pagination: z.object({ page: z.int(), page_size: z.literal(10), total: z.int().nonnegative() }),
});
const detailSchema = z.object({ info: z.object({
  cid: z.string(), error_reason: z.record(z.string(), z.string()).nullish(),
}) });

export async function readRepairTasks(
  list: (page: number) => Promise<unknown>,
  detail: (cid: string) => Promise<unknown>,
  progress: (done: number, total: number) => void,
) {
  const albums: z.infer<typeof album>[] = [];
  let total: number | undefined;
  for (let index = 1; ; index++) {
    const result = pageSchema.parse(await list(index));
    total ??= result.pagination.total;
    if (result.pagination.page !== index || result.pagination.total !== total ||
        result.list.length !== Math.min(10, total - albums.length)) throw new Error("火龙列表发生变化，请重新启动");
    albums.push(...result.list);
    if (albums.length === total) break;
  }
  if (new Set(albums.map(a => a.cid)).size !== total) throw new Error("专辑 CID 重复，请重新启动");
  const tasks = [];
  progress(0, total);
  for (let i = 0; i < total; i += 3) {
    const batch = await Promise.all(albums.slice(i, i + 3).map(async row => {
      const { info } = detailSchema.parse(await detail(row.cid));
      if (info.cid !== row.cid) throw new Error("火龙详情 CID 不匹配，请重新启动");
      return { ...row, error_reason: info.error_reason ?? {} };
    }));
    tasks.push(...batch);
    progress(tasks.length, total);
  }
  return tasks;
}

export type RepairTask = Awaited<ReturnType<typeof readRepairTasks>>[number];

export async function fetchRepairTasks(storageState: BrowserContextOptions["storageState"],
  progress: (done: number, total: number) => void) {
  const browser = await launchHuolongBrowser();
  try {
    const page = await browser.newPage({ storageState, locale: "zh-CN" })
      .catch(() => { throw new Error("无法读取火龙登录状态，请先登录该账号"); });
    const api = page.context().request;
    const list = await pageRequest(page, "/kairos/list?cover_verify_status=102&shelf_status=1", listPath);
    for (const [key, value] of Object.entries({ page_size: "10", cover_type: "3", shelf_status: "1", cover_verify_status: "102", keyword: "", sort_type: "0" })) {
      list.searchParams.set(key, value);
    }
    const detail = new URL(list);
    detail.pathname = listPath.replace(/GetList$/, "GetCoverDetailInfo");
    for (const key of Array.from(detail.searchParams.keys())) {
      if (!["g_actk", "g_vstk", "refer", "origin"].includes(key)) detail.searchParams.delete(key);
    }
    return await readRepairTasks(index => {
      list.searchParams.set("page", String(index));
      return requestData(api, list);
    }, async cid => {
      try { return await requestData(api, detail, { cid }); }
      catch {
        await delay(1200);
        return requestData(api, detail, { cid });
      }
    }, progress);
  } finally {
    await browser.close();
  }
}
