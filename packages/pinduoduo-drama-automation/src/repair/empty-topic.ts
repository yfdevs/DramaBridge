import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright";
import { z } from "zod";
import { parsePinduoduoRead } from "../shared/read-response.js";
import { exactTopics, type Topic } from "./episode-api.js";
import type { Entry } from "./episode-journal.js";
import { boundWorkNumber, episodeNumber, resemblesEpisode } from "./episode-number.js";
import { searchWorks, type WorkPage } from "./episode-works.js";
import { requestPinduoduoPageApi } from "./page-api.js";
import { pinduoduoRepairId } from "./records.js";

type Work = WorkPage["feeds"][number];
const pickerRow = z.object({
  feed_id: pinduoduoRepairId, desc: z.string().nullish(),
  forbidden: z.boolean(), in_current_topic: z.boolean(),
});
type Candidate = z.infer<typeof pickerRow>;
const pickerPage = z.object({ success: z.literal(true), result: z.object({
  total_count: z.number().int().nonnegative(), has_more: z.boolean(),
  page_context: z.string().nullish(), feed_list: z.array(pickerRow).nullish(),
}) });

async function readPicker(page: Page, uid: string, detail: Topic, log?: (event: string, data: Record<string, unknown>) => void) {
  const seen = new Set<string>(), candidates = new Map<string, Candidate>();
  let cursor: string | null = null;
  let total: number | undefined;
  let remaining: boolean | undefined;
  for (;;) {
    const response = await requestPinduoduoPageApi(page, "/mms/gaia/topic/user_feed_list", {
      anchor_uid: uid, topic_id: detail.topic_id, from_high_light: false,
      page_context: cursor, desc: detail.topic_title,
    });
    const result = parsePinduoduoRead(pickerPage, response.body, "读取短剧可选作品").result;
    total ??= result.total_count;
    // Live picker reports remaining rows including this page (100,80,60,...).
    // Lock the convention on page two and still reconcile every ID against page one.
    if (candidates.size && remaining === undefined) remaining = result.total_count !== total;
    const expected = remaining ? total - candidates.size : total;
    log?.("读取绑定候选", { topic: detail.topic_id, title: detail.topic_title, page: seen.size + 1,
      total, expected, reported: result.total_count, count: result.feed_list?.length ?? 0, matched: candidates.size });
    if (expected !== result.total_count)
      throw Error("绑定候选第 " + (seen.size + 1) + " 页数量异常，预计 " + expected + "，返回 " + result.total_count + "，未提交");
    for (const item of result.feed_list ?? []) {
      if (candidates.has(item.feed_id)) throw Error("绑定候选视频重复，未提交");
      candidates.set(item.feed_id, item);
    }
    if (!result.has_more) {
      if (candidates.size !== total) throw Error("绑定候选分页不完整，未提交");
      return candidates;
    }
    cursor = result.page_context ?? null;
    if (!cursor || seen.has(cursor) || !result.feed_list?.length || candidates.size >= total)
      throw Error("绑定候选分页异常，未提交");
    seen.add(cursor);
    await delay(250);
  }
}

// The edit picker can include rejected videos. A slot needs the same ID and
// full episode name in both the approved tab and the current topic's picker.
export function emptyTopicPlan(detail: Topic, count: number, edits: Entry[], approved: Work[], rejected: Work[],
  candidates: ReadonlyMap<string, Candidate>) {
  if (detail.order.length || detail.feed_list.length || detail.feeds_count !== 0 ||
      !detail.topic_cover || !Number.isSafeInteger(count) || count < 2 || count > 100000)
    throw Error("原剧不为空、封面缺失或计划集数异常，暂停自动绑定");
  const title = detail.topic_title;
  const slots = new Map<number, string>();
  const excluded = new Set([...rejected.map(work => work.feedId), ...edits.map(ep => ep.feedId)]);
  const receipts = new Map<number, string>();
  for (const ep of edits) {
    if (ep.stage !== "approved" || !ep.unbound || !ep.newId || ep.order.length ||
        ep.title !== title || ep.count !== count || ep.auditStatus === 2 ||
        ep.position > count || receipts.has(ep.position) || ep.versionConflict || ep.hold)
      throw Error("空剧的补传回执、集号或原剧信息不一致，未绑定");
    receipts.set(ep.position, ep.newId);
  }
  for (const work of approved) {
    const pos = episodeNumber(title, work.desc) ?? episodeNumber(title, work.title);
    if (!pos) continue;
    if (pos > count || boundWorkNumber(title, work.desc, work.title) !== pos)
      throw Error("已通过作品的集号冲突或超出计划集数，未绑定");
    if (work.memo?.trim() || excluded.has(work.feedId))
      throw Error("第 " + pos + " 集同时存在通过和拒审信息，未绑定");
    const pinned = receipts.get(pos);
    if (pinned && pinned !== work.feedId) continue;
    const candidate = candidates.get(work.feedId);
    if (!candidate || candidate.forbidden || candidate.in_current_topic ||
        episodeNumber(title, candidate.desc) !== pos)
      throw Error("第 " + pos + " 集已被占用或不在当前短剧可选作品中，未绑定");
    if (slots.has(pos)) throw Error("第 " + pos + " 集有多条同名过审作品，未绑定");
    slots.set(pos, work.feedId);
  }
  const missing: number[] = [];
  const order = Array.from({ length: count }, (_, i) => {
    const id = slots.get(i + 1);
    if (!id) missing.push(i + 1);
    return id;
  });
  if (new Set(slots.values()).size !== slots.size) throw Error("过审视频 ID 重复，未绑定");
  return { matched: slots.size, count, missing, order: missing.length ? undefined : order as string[] };
}

export function missingOriginals(title: string, missing: number[], edits: Entry[], works: Work[],
  candidates: Iterable<Candidate>) {
  const occupied = new Set(edits.map(row => row.position));
  for (const work of works) {
    const n = boundWorkNumber(title, work.desc, work.title);
    if (n) occupied.add(n);
    else if (resemblesEpisode(title, work.desc) || resemblesEpisode(title, work.title))
      throw Error("有同剧作品集号不明确，暂停网盘补传");
  }
  for (const item of candidates) {
    const n = episodeNumber(title, item.desc);
    if (n) occupied.add(n);
    else if (!item.desc?.trim() || resemblesEpisode(title, item.desc))
      throw Error("绑定候选中有集号不明确的作品，暂停网盘补传");
  }
  return missing.filter(position => !occupied.has(position));
}

export async function reviewEmptyTopic(page: Page, uid: string, detail: Topic, count: number,
  status: number, edits: Entry[], log?: (event: string, data: Record<string, unknown>) => void,
  checkAbsent = false) {
  const title = detail.topic_title;
  const matches = await exactTopics(page, uid, title);
  const item = matches.get(detail.topic_id);
  if (matches.size !== 1 || !item?.editable || !item.empty || item.count !== count ||
      item.status !== status || status !== 0 || detail.short_play_audit_status !== 0 || !detail.creator_type ||
      detail.charge || detail.short_play_charge_vo?.charge || detail.schedule_time || detail.highlight_list?.length ||
      [...(await exactTopics(page, uid, title, true)).keys()].some(id => id !== detail.topic_id))
    throw Error("同名短剧不唯一或原剧不再是可编辑的免费待完结空剧，未绑定");
  const approved = await searchWorks(page, uid, title, 1);
  const rejected = await searchWorks(page, uid, title, 3);
  log?.("作品查询完成", { topic: detail.topic_id, title, approved: approved.length, rejected: rejected.length });
  const candidates = await readPicker(page, uid, detail, log);
  const plan = emptyTopicPlan(detail, count, edits, approved, rejected, candidates);
  log?.("空剧集序核对", { topic: detail.topic_id, title, ...plan });
  let absent: number[] = [];
  if (checkAbsent && plan.missing.length && plan.matched) {
    const all = await searchWorks(page, uid, title, 0);
    const pending = await searchWorks(page, uid, title, 2);
    absent = missingOriginals(title, plan.missing, edits, [...all, ...pending, ...approved, ...rejected], candidates.values());
    log?.("排除审核中、拒审及已有作品", { title, positions: absent, missing: plan.missing });
  }
  return { ...plan, absent };
}
