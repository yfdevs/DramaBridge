import { parsePinduoduoRead } from "../shared/read-response.js";
import { z } from "zod";
import type { Page } from "playwright";
import { setTimeout as delay } from "node:timers/promises";
import { pinduoduoRepairId, type PinduoduoRepairVideo } from "./records.js";
import type { RepairScanOptions } from "./collector.js";

const topicId = z.union([pinduoduoRepairId, z.number().int().safe().nonnegative().transform(String)]);
export const repairTopicPageSchema = z.object({ success: z.literal(true), result: z.object({
  has_more: z.boolean(), total_count: z.number().int().nonnegative(),
  topic_list: z.array(z.object({ topic_id: topicId, title: z.string(), status: z.number().int(), plan_count: z.number().int().nonnegative(), page_context: z.string().optional() })),
}) });
export const repairTopicDetailSchema = z.object({ success: z.literal(true), result: z.object({
  topic_id: topicId, topic_title: z.string(), status: z.number().int(), short_play_audit_status: z.number().int().nullish(), feeds_count: z.number().int().nonnegative(),
  feed_list: z.array(z.object({ feed_id: pinduoduoRepairId, desc: z.string(), status: z.number().int(),
    reject_tip: z.string().nullish(), publish_time: z.number().int().nonnegative(),
    cover_url: z.string().nullish(), media_url: z.string().nullish(),
  }).passthrough()).nullish().transform(feeds => feeds ?? []),
}) });

export function topicIssueVideos(raw: unknown, topic: { id: string; title: string; episodes: number; auditStatus: number }, creatorUid: string, subjectName: string): PinduoduoRepairVideo[] {
  const { result } = parsePinduoduoRead(repairTopicDetailSchema, raw, `读取《${topic.title}》剧详情`);
  if (result.topic_id !== topic.id || result.topic_title !== topic.title) throw new Error("剧详情与目录不匹配，未写入");
  // The list's status selects the visible audit tab. Detail.status is publication state,
  // and short_play_audit_status can describe a later edit; neither is the list audit category.
  if (result.feed_list.length !== result.feeds_count) throw new Error("剧详情返回的剧集不完整，未推进采集进度");
  const ids = result.feed_list.map(feed => feed.feed_id);
  if (new Set(ids).size !== ids.length) throw new Error("剧详情有重复视频 ID，未写入");
  return result.feed_list.flatMap((feed, index) => {
    if (feed.status !== 3 && !feed.reject_tip?.trim()) return [];
    return [{ feedId: feed.feed_id, desc: feed.desc, status: feed.status,
      memo: feed.reject_tip ?? "", publishTime: feed.publish_time, coverUrl: feed.cover_url,
      mediaUrl: feed.media_url, creatorUid, subjectName, collectedAt: new Date().toISOString(),
      dramaTitle: topic.title, episodeNumber: index + 1, episodeCount: topic.episodes,
      dramaAuditStatus: topic.auditStatus === 1 ? "审核通过" as const : topic.auditStatus === 2 ? "审核未通过" as const : "未核实" as const,
      videoStatus: feed.status === 3 ? "已失效" : `平台状态${feed.status}`,
    }];
  });
}

/** Read the same detail response shown by each drama's edit page, without clicking or saving. */
export async function scanPinduoduoReviewedDramaIssues(page: Page, creator: { uid: string; name: string }, subjectName: string, options: RepairScanOptions, onIssue?: (video: PinduoduoRepairVideo) => Promise<boolean>) {
  const uid = pinduoduoRepairId.parse(creator.uid);
  if (!Number.isSafeInteger(options.startPage) || options.startPage < 1 || !Number.isSafeInteger(options.maxPages) || options.maxPages < 1) throw new Error("无效的采集页数");
  let number = 1, processed = 0;
  const checked = new Set<string>();
  const catalog = new Map((options.catalog?.creatorUid === uid ? options.catalog.topics : []).map(topic => [topic.id, topic]));
  const read = async (endpoint: string, body: Record<string, unknown>) => {
    options.signal.throwIfAborted();
    const label = endpoint.endsWith("/list") ? "短剧目录" : "剧集详情";
    const response = await page.request.post("https://mcn.pinduoduo.com" + endpoint,
      { data: { ...body, anchor_uid: uid }, maxRedirects: 0, timeout: 30000 });
    try {
      options.signal.throwIfAborted();
      const payload = await response.json().catch(() => undefined);
      if (!response.ok()) {
        if (payload?.success === false) parsePinduoduoRead(z.unknown(), payload, label);
        throw new Error(`${label}读取失败（HTTP ${response.status()}）`);
      }
      return payload;
    } finally { await response.dispose(); }
  };
  for (const [tab, offline] of [[1, false], [0, false], [1, true], [0, true]] as const) {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (;;) {
      const { result } = parsePinduoduoRead(repairTopicPageSchema, await read("/mms/gaia/topic/list", {
        tab_type: tab, include_status: [0, 3, 1, 2], need_show_offline: offline, wait_online: false,
        ...(cursor ? { page_context: cursor } : {}),
      }), `读取${tab === 1 ? "已提报" : "待提报"}短剧目录第 ${number} 页`);
      const fingerprint = result.topic_list.map(topic => topic.topic_id).join(",");
      if (seen.has(fingerprint) || (!result.topic_list.length && result.has_more)) throw new Error("短剧目录分页重复或异常");
      seen.add(fingerprint);
      if (number >= options.startPage) {
        const videos: PinduoduoRepairVideo[] = [];
        for (const topic of result.topic_list) {
          if (checked.has(topic.topic_id)) continue;
          checked.add(topic.topic_id);
          options.onProgress(`正在检查《${topic.title}》的剧集`);
          await delay(1000, undefined, { signal: options.signal });
          const detail = await read("/mms/gaia/topic/query/detail", { topic_id: topic.topic_id });
          const issues = topicIssueVideos(detail, { id: topic.topic_id, title: topic.title, episodes: topic.plan_count, auditStatus: topic.status }, uid, subjectName);
          options.onProgress(`《${topic.title}》发现 ${issues.length} 集问题视频`);
          if (issues.length) {
            catalog.set(topic.topic_id, { id: topic.topic_id, title: topic.title, episodes: topic.plan_count });
            options.onCatalog?.({ creatorUid: uid, creatorName: creator.name, complete: false, fetchedAt: new Date().toISOString(), topics: [...catalog.values()] });
          }
          for (const video of issues) {
            options.signal.throwIfAborted();
            if (onIssue) {
              if (await onIssue(video)) return;
            } else videos.push(video);
          }
        }
        processed++;
        const more = result.has_more || tab === 1 || !offline;
        if (await options.onPage(videos, { page: number, nextPage: more ? number + 1 : 1,
          total: result.total_count, creatorUid: uid, processedPages: processed, plannedPages: options.maxPages })) return;
        if (processed >= options.maxPages) return;
      }
      number++;
      if (!result.has_more) break;
      cursor = result.topic_list[result.topic_list.length - 1]?.page_context;
      if (!cursor) throw new Error("短剧目录缺少分页游标");
      await delay(1000, undefined, { signal: options.signal });
    }
  }
}
