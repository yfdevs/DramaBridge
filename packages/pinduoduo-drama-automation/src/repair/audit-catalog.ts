import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright";
import { listTopics, catalogAuditReason } from "./episode-api.js";

export async function readAuditCatalog(page: Page, uid: string, targetIds: string[]) {
  const remaining = new Set(targetIds);
  if (!remaining.size) throw Error("没有需要核对的改剧 ID");
  const cursors = new Set<string>();
  const topics = new Set<string>();
  const rows = [];
  let cursor: string | undefined;
  let total: number | undefined;
  let pages = 0;
  do {
    if (cursor) await delay(250);
    const result = await listTopics(page, uid, undefined, cursor);
    total ??= result.total;
    if (result.total !== total) throw Error("查询期间剧目总数变化，请重新统计");
    pages++;
    for (const item of result.results) {
      if (topics.has(item.topic)) throw Error("剧目分页出现重复 ID，请重新统计");
      topics.add(item.topic);
      if (!remaining.delete(item.topic)) continue;
      rows.push({ topic: item.topic, title: item.title, count: item.count,
        auditStatus: item.status, reason: catalogAuditReason(item) });
    }
    if (topics.size > total) throw Error("返回剧目数超过平台总数");
    if (!remaining.size) break;
    cursor = result.next ?? undefined;
    if (cursor && (cursors.has(cursor) || topics.size >= total))
      throw Error("剧目分页游标或数量异常，未生成过审率");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (remaining.size && topics.size !== total) throw Error("剧目未取全，请重新查询");
  return { uid, pages, rows, checkedAt: new Date().toISOString() };
}
