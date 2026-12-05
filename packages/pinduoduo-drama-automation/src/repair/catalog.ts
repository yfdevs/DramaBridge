import { requestPinduoduoPageApi } from "./page-api.js";
import { z } from "zod";
import type { BrowserContext, Page, Response } from "playwright";
import { setTimeout as delay } from "node:timers/promises";
import { matchRepairEpisode, type PinduoduoRepairCatalog, type PinduoduoRepairTopic } from "./records.js";

const schema = z.object({ success: z.literal(true), result: z.object({ has_more: z.boolean(), total_count: z.number().int(), topic_list: z.array(z.object({ topic_id: z.union([z.number().int().safe(), z.string().regex(/^\d+$/)]), title: z.string(), plan_count: z.number().int().nonnegative(), page_context: z.string().optional() })) }) });
export function createRepairCatalog(context: BrowserContext, uid: string, options: { signal: AbortSignal; catalog?: PinduoduoRepairCatalog; onCatalog?: (catalog: PinduoduoRepairCatalog) => void; onProgress: (message: string) => void }) {
  const fresh = options.catalog?.creatorUid === uid && Date.now() - Date.parse(options.catalog.fetchedAt) < 86400000;
  const topics = new Map<string, PinduoduoRepairTopic>((fresh ? options.catalog!.topics : []).map(topic => [topic.id, topic]));
  let complete = fresh && options.catalog!.complete;
  let page: Page | undefined;
  let first = true;
  let cursor: string | undefined;
  let refreshed = !fresh;
  const seen = new Set<string>();
  const read = async () => {
    options.signal.throwIfAborted();
    page ??= await context.newPage();
    const target = page;
    let body: unknown;
    if (first) {
      const response = target.waitForResponse((item: Response) => {
        const url = new URL(item.url());
        if (url.origin !== "https://mcn.pinduoduo.com" || url.pathname !== "/mms/gaia/topic/list") return false;
        try { const input = item.request().postDataJSON(); return input.anchor_uid === uid && input.tab_type === 1; } catch { return false; }
      }, { timeout: 30000 });
      void response.catch(() => undefined);
      await target.goto(`https://mcn.pinduoduo.com/home/creator/shortplayManage?uid=${uid}`, { waitUntil: "domcontentloaded", timeout: 60000 });
      const result = await response;
      if (!result.ok()) throw new Error(`短剧目录读取失败（HTTP ${result.status()}）`);
      body = await result.json();
      first = false;
    } else {
      if (!cursor) throw new Error("短剧目录缺少分页游标，已保留已读取目录");
      await delay(3500, undefined, { signal: options.signal });
      const result = await requestPinduoduoPageApi(target, "/mms/gaia/topic/list", {
        include_status: [0, 3, 1, 2], page_context: cursor, tab_type: 1,
        need_show_offline: false, wait_online: false, anchor_uid: uid,
      });
      if (result.status !== 200) throw new Error(`短剧目录接口读取失败（HTTP ${result.status}）`);
      body = result.body;
    }
    options.signal.throwIfAborted();
    const { result: data } = schema.parse(body);
    cursor = data.topic_list[data.topic_list.length - 1]?.page_context;
    const fingerprint = data.topic_list.map(topic => topic.topic_id).join(",");
    if (seen.has(fingerprint) || (!data.topic_list.length && data.has_more)) throw new Error("短剧目录分页异常，请稍后重试");
    seen.add(fingerprint);
    for (const topic of data.topic_list) topics.set(String(topic.topic_id), { id: String(topic.topic_id), title: topic.title, episodes: topic.plan_count });
    complete = !data.has_more;
    options.onProgress(`正在匹配剧名与集数，已读取 ${topics.size} 部短剧目录`);
    options.onCatalog?.({ creatorUid: uid, fetchedAt: new Date().toISOString(), complete, topics: [...topics.values()] });
  };
  return {
    uniqueTopic(title: string) {
      const matches = [...topics.values()].filter(topic => topic.title === title);
      return matches.length === 1 ? matches[0] : undefined;
    },
    async match(title: string) {
      let result = matchRepairEpisode(title, [...topics.values()]);
      if (!result && complete && !refreshed) { complete = false; refreshed = true; }
      while (!result && !complete) { await read(); result = matchRepairEpisode(title, [...topics.values()]); }
      return result;
    },
    async close() { await page?.close().catch(() => undefined); },
  };
}
