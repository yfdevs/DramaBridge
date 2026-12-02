import { z } from "zod";
import type { Page } from "playwright";
import { setTimeout as delay } from "node:timers/promises";
import { requestPinduoduoPageApi } from "./page-api.js";
import { pinduoduoRepairId, type PinduoduoRepairVideo } from "./records.js";
import type { RepairScanOptions } from "./collector.js";

const topicId = z.union([pinduoduoRepairId, z.number().int().safe().nonnegative().transform(String)]);
export const repairTopicPageSchema = z.object({ success: z.literal(true), result: z.object({
  has_more: z.boolean(), total_count: z.number().int().nonnegative(),
  topic_list: z.array(z.object({ topic_id: topicId, title: z.string(), status: z.number().int(), plan_count: z.number().int().nonnegative(), page_context: z.string().optional() })),
}) });
export const repairTopicDetailSchema = z.object({ success: z.literal(true), result: z.object({
  topic_id: topicId, topic_title: z.string(), status: z.number().int(), short_play_audit_status: z.number().int(), feeds_count: z.number().int().nonnegative(),
  feed_list: z.array(z.object({ feed_id: pinduoduoRepairId, desc: z.string(), status: z.number().int(),
    reject_tip: z.string().nullish(), publish_time: z.number().int().nonnegative(),
    cover_url: z.string().nullish(), media_url: z.string().nullish(),
  }).passthrough()),
}) });

export function topicIssueVideos(raw: unknown, topic: { id: string; title: string; episodes: number; auditStatus: number }, creatorUid: string, subjectName: string): PinduoduoRepairVideo[] {
  const { result } = repairTopicDetailSchema.parse(raw);
  if (result.topic_id !== topic.id || result.topic_title !== topic.title) throw new Error("剧详情与目录不匹配，未写入");
  // The list's status selects the visible audit tab. Detail.status is publication state,
  // and short_play_audit_status can describe a later edit; neither is the list audit category.
  if (![1, 2].includes(topic.auditStatus)) return [];
  if (result.feed_list.length !== result.feeds_count) throw new Error("剧详情返回的剧集不完整，未推进采集进度");
  const ids = result.feed_list.map(feed => feed.feed_id);
  if (new Set(ids).size !== ids.length) throw new Error("剧详情有重复视频 ID，未写入");
  return result.feed_list.flatMap((feed, index) => {
    if (feed.status !== 3 && !feed.reject_tip?.trim()) return [];
    return [{ feedId: feed.feed_id, desc: feed.desc, status: feed.status,
      memo: feed.reject_tip ?? "", publishTime: feed.publish_time, coverUrl: feed.cover_url,
      mediaUrl: feed.media_url, creatorUid, subjectName, collectedAt: new Date().toISOString(),
      dramaTitle: topic.title, episodeNumber: index + 1, episodeCount: topic.episodes,
      dramaAuditStatus: topic.auditStatus === 1 ? "审核通过" as const : "审核未通过" as const,
      videoStatus: feed.status === 3 ? "已失效" : `平台状态${feed.status}`,
    }];
  });
}

/** Read the same detail response shown by each drama's edit page, without clicking or saving. */
export async function scanPinduoduoReviewedDramaIssues(page: Page, creator: { uid: string; name: string }, subjectName: string, options: RepairScanOptions) {
  const uid = pinduoduoRepairId.parse(creator.uid);
  if (!Number.isSafeInteger(options.startPage) || options.startPage < 1 || !Number.isSafeInteger(options.maxPages) || options.maxPages < 1) throw new Error("无效的采集页数");
  let cursor: string | undefined;
  let number = 1, processed = 0;
  const seen = new Set<string>();
  const read = async (endpoint: string, body: Record<string, unknown>) => {
    options.signal.throwIfAborted();
    const response = await requestPinduoduoPageApi(page, endpoint, { ...body, anchor_uid: uid });
    if (response.status !== 200) throw new Error(`短剧接口读取失败（HTTP ${response.status}）`);
    options.signal.throwIfAborted(); return response.body;
  };
  for (;;) {
    const { result } = repairTopicPageSchema.parse(await read("/mms/gaia/topic/list", {
      include_status: [0, 3, 1, 2], tab_type: 1, need_show_offline: false, wait_online: false,
      ...(cursor ? { page_context: cursor } : {}),
    }));
    const fingerprint = result.topic_list.map(topic => topic.topic_id).join(",");
    if (seen.has(fingerprint) || (!result.topic_list.length && result.has_more)) throw new Error("短剧目录分页重复或异常，未推进进度");
    seen.add(fingerprint);
    if (number >= options.startPage) {
      const videos: PinduoduoRepairVideo[] = [];
      for (const topic of result.topic_list) {
        if (![1, 2].includes(topic.status)) continue;
        await delay(1000, undefined, { signal: options.signal });
        const detail = await read("/mms/gaia/topic/query/detail", { topic_id: topic.topic_id });
        const issues = topicIssueVideos(detail, { id: topic.topic_id, title: topic.title, episodes: topic.plan_count, auditStatus: topic.status }, uid, subjectName);
        videos.push(...issues);
        options.onProgress(`已检查${topic.status === 1 ? "审核通过" : "审核未通过"}短剧《${topic.title}》，发现 ${issues.length} 集问题视频`);
      }
      processed++;
      await options.onPage(videos, { page: number, nextPage: result.has_more ? number + 1 : 1,
        total: result.total_count, creatorUid: uid, processedPages: processed, plannedPages: options.maxPages });
      if (processed >= options.maxPages) return;
    }
    if (!result.has_more) {
      if (!processed) await options.onPage([], { page: number, nextPage: 1, total: result.total_count, creatorUid: uid, processedPages: 0, plannedPages: 0 });
      return;
    }
    cursor = result.topic_list[result.topic_list.length - 1]?.page_context;
    if (!cursor) throw new Error("短剧目录缺少分页游标，未推进进度");
    number++;
    await delay(1000, undefined, { signal: options.signal });
  }
}
