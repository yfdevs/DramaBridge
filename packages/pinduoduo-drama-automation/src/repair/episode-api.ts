import type { Page } from "playwright";
import { z } from "zod";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PINDUODUO_MCN_ORIGIN as origin } from "../shared/constants.js";
import {
  countPinduoduoUploadedVideos,
  ensureVideoDescriptions,
  preparePinduoduoUploadCards,
  readPlatformUploadFailure,
  splitPinduoduoVideoFiles,
  waitForPinduoduoVideoUploads,
  type PinduoduoUploadRecovery,
} from "../app/approved-shortplay-cycle.js";
import { publishAllUploadedVideos } from "../app/publish-videos.js";
import { requestPinduoduoPageApi } from "./page-api.js";
import { repairTopicDetailSchema, repairTopicPageSchema } from "./drama-issues.js";
import { parsePinduoduoRead } from "../shared/read-response.js";
import { pinduoduoRepairId } from "./records.js";
import { boundWorkNumber } from "./episode-number.js";
import { episodeFileName } from "./episode-media.js";
import { findWork, searchWorks, type WorkPage, type EpisodeSource } from "./episode-works.js";

export async function listTopics(page: Page, uid: string, title?: string, cursor?: string, includeOffline = false) {
  const response = await requestPinduoduoPageApi(page, "/mms/gaia/topic/list", {
    anchor_uid: uid,
    include_status: [0, 3, 1, 2],
    tab_type: 1,
    need_show_offline: includeOffline,
    wait_online: false,
    page_context: cursor ?? null,
    ...(title ? { title } : {}),
  });
  const data = parsePinduoduoRead(repairTopicPageSchema, response.body, "查询剧目").result;
  const next = data.has_more ? data.topic_list[data.topic_list.length - 1]?.page_context : null;
  if (data.has_more && (!next || next === cursor)) throw Error("剧目分页异常，请刷新");
  return {
    uid,
    total: data.total_count,
    results: data.topic_list.map((t) => ({
      topic: t.topic_id,
      title: t.title,
      count: t.plan_count,
      status: t.status,
      ...(t.feeds_count === 0 ? { empty: true, editable: t.user_can_edit === true &&
        t.cannot_publish_video_edit === false && !t.charge && !t.wait_online } : {}),
      ...(t.status === 2
        ? {
            canDelete:
              t.user_can_delete === true &&
              t.agency_short_play_del_audit_status === 4 &&
              !t.wait_online &&
              !t.charge,
            modified: t.gmt_modified,
          }
        : {}),
      ...(t.reject_tips ? { tip: t.reject_tips } : {}),
      ...(t.short_feed_failed_tips ? { failure: t.short_feed_failed_tips } : {}),
    })),
    next,
  };
}
export type CatalogItem = Awaited<ReturnType<typeof listTopics>>["results"][number];
export function catalogAuditReason(item: CatalogItem) {
  return [...new Set([item.tip, item.failure].filter((text): text is string => typeof text === "string" && !!text.trim()).map(text => text.trim()))].join("；") || undefined;
}

export async function exactTopics(page: Page, uid: string, title: string, includeOffline = false) {
  const results = new Map<string, CatalogItem>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const data = await listTopics(page, uid, title.trim(), cursor, includeOffline);
    for (const item of data.results) {
      if (item.title.trim() !== title.trim()) continue;
      if (results.has(item.topic)) throw Error("剧目目录分页重复，请刷新核对审核状态");
      results.set(item.topic, item);
    }
    if (!data.next) break;
    if (seen.has(data.next)) throw Error("剧目分页重复，请刷新");
    seen.add(data.next);
    cursor = data.next;
  } while (cursor);
  return results;
}

const detailSchema = repairTopicDetailSchema.shape.result.extend({
  topic_cover: z.string().nullish(),
  creator_type: z.number().int().nullish(),
  topic_apply: z.unknown().optional(),
  charge: z.unknown().optional(),
  short_play_charge_vo: z.object({ charge: z.unknown().optional() }).nullish(),
  schedule_time: z.unknown().optional(),
  highlight_list: z.array(z.unknown().optional()).nullish(),
}).passthrough();
export async function readTopic(page: Page, uid: string, topic: string) {
  const response = await requestPinduoduoPageApi(page, "/mms/gaia/topic/query/detail", {
    anchor_uid: uid,
    topic_id: topic,
  });
  const d = parsePinduoduoRead(
    z.object({ success: z.literal(true), result: detailSchema }),
    response.body,
    "读取剧集详情",
  ).result;
  const order = d.feed_list.map((f) => f.feed_id);
  if (d.topic_id !== topic || new Set(order).size !== order.length)
    throw Error("剧目不符或集序不完整");
  return { ...d, order };
}
export type Topic = Awaited<ReturnType<typeof readTopic>>;
// The topic API sometimes hides names that the works API still exposes.
// Enrich by exact video ID only; never use row order or a nearby episode.
export async function readNamedTopic(page: Page, uid: string, topic: string): Promise<Topic> {
  const detail = await readTopic(page, uid, topic);
  if (detail.feed_list.every(feed => feed.desc?.trim())) return detail;
  const works = new Map((await searchWorks(page, uid, detail.topic_title, 0)).map(work => [work.feedId, work]));
  return { ...detail, feed_list: detail.feed_list.map(feed => {
    if (feed.desc?.trim()) return feed;
    const work = works.get(feed.feed_id);
    const number = boundWorkNumber(detail.topic_title, work?.desc, work?.title);
    if (!number) return feed;
    const desc = [work?.desc, work?.title].find(name => boundWorkNumber(detail.topic_title, name, undefined) === number);
    return { ...feed, desc: desc! };
  }) };
}
export function createVideoLookup(page: Page, uid: string) {
  const pages = new Map<string, WorkPage>();
  return async (title: string, feed: EpisodeSource, refresh = false) => {
    if (!refresh && feed.mediaUrl) return feed.mediaUrl;
    if (refresh) {
      pages.clear();
      for (const status of [3, 0] as const) {
        const work = (await searchWorks(page, uid, title, status)).find(
          (w) => w.feedId === feed.feedId,
        );
        if (work?.mediaUrl) return work.mediaUrl;
      }
    }
    if (!feed.publishTime) return;
    if (feed.reason) {
      const failed = await findWork(page, uid, feed.feedId, feed.publishTime, 3, pages);
      if (failed?.mediaUrl) return failed.mediaUrl;
    }
    return (await findWork(page, uid, feed.feedId, feed.publishTime, undefined, pages))?.mediaUrl;
  };
}

export async function audit(
  page: Page,
  uid: string,
  newId: string,
  time: number,
  expected: { title: string; position: number },
  pages?: Map<string, WorkPage>,
) {
  for (const [filter, stage] of [
    [3, "rejected"],
    [2, "review"],
    [1, "approved"],
  ] as const) {
    const work = await findWork(page, uid, newId, time, filter, pages);
    if (work) {
      const uploadedName = episodeFileName(expected.title, expected.position).slice(0, -4);
      const fromUpload = (name?: string | null) =>
        name?.trim() === uploadedName ? "第" + expected.position + "集" : name;
      const number = boundWorkNumber(expected.title, fromUpload(work.desc), fromUpload(work.title));
      if (number !== expected.position) throw Error("补传回执与实际作品集号不匹配，需核对视频 ID");
      if (filter === 1 && work.memo?.trim()) throw Error("作品状态与审核提示冲突");
      return { stage, note: work.memo?.trim() || (stage === "rejected" ? "作品管理未通过，平台未返回详细拒因，需剪辑复看后重新验收" : "") };
    }
  }
  throw Error("尚未查到补传作品，请稍后再查");
}
const contractSchema = z.object({
  shortPlayActivityVer: z.object({ version: z.string().min(1) }).optional(),
});
async function post(page: Page, uid: string, path: string, body: Record<string, unknown>) {
  return page.evaluate(
    async ({ origin, path, body, uid }) => {
      const here = new URL(location.href);
      if (
        here.origin !== origin ||
        here.searchParams.getAll("uid").length !== 1 ||
        here.searchParams.get("uid") !== uid ||
        here.pathname !== "/home/creator/shortplayManage"
      )
        throw Error("达人页面已变化");
      const response = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        redirect: "error",
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      const data = await response.json();
      if (
        path === "/mms/gaia/topic/delete" &&
        response.ok &&
        data?.success === false &&
        data.result == null
      ) {
        return { result: false, reason: String(data.error_msg || data.errorMsg || "平台拒绝删除") };
      }
      if (!response.ok || data.success !== true || data.result?.warnCode || data.result?.warn_code)
        throw Error(data.error_msg || data.errorMsg || "平台提交或查询未确认");
      return data as { result: unknown };
    },
    { origin, path, body, uid },
  );
}
async function contract(page: Page, uid: string) {
  return contractSchema.parse(
    (await post(page, uid, "/mms/backbone/mcn/video/signed_contract/query", { uid })).result,
  );
}
export async function agreements(page: Page, uid: string) {
  const version = (await contract(page, uid)).shortPlayActivityVer?.version;
  const rule = z.object({
    protocolId: z.number().int().positive(),
    protocolName: z.string(),
    contentUrl: z.url({ protocol: /^https$/ }),
  });
  const data = z
    .object({ map: z.object({ "10001": rule, "10002": rule }) })
    .parse((await post(page, uid, "/api/cafe/video_protocol/query", { sourceType: 2 })).result);
  const items = [data.map["10001"], data.map["10002"]];
  const ids = items.map((i) => i.protocolId);
  if (!version || ids[0] === ids[1]) throw Error("未获取完整替换协议");
  return { version, ids, items };
}

function repairUploadNames(uid: string, files: string[], declarations: number[]) {
  pinduoduoRepairId.parse(uid);
  const names = files.map((file) => basename(file));
  if (
    splitPinduoduoVideoFiles(files).length !== 1 ||
    declarations.length !== files.length ||
    names.some(
      (name, index) =>
        !/^.+\.(?:mp4|mov|m4v|wmv|avi)$/i.test(name) || ![1, 2, 3, 4].includes(declarations[index]),
    )
  ) {
    throw Error("补传文件或内容声明不完整，已停止上传");
  }
  if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) {
    throw Error("补传文件同名，无法核对集序");
  }
  return names;
}

function checkUploadAccount(page: Page, uid: string) {
  const here = new URL(page.url());
  if (
    here.origin !== origin ||
    here.pathname !== "/home/creator/publish" ||
    here.searchParams.getAll("uid").length !== 1 ||
    here.searchParams.get("uid") !== uid
  ) {
    throw Error("发布账号已变化，已停止补传");
  }
}

async function checkUploadCards(page: Page, uid: string, names: string[]) {
  checkUploadAccount(page, uid);
  const cards = await page.locator("p", { hasText: /^\s*文件名：/ }).allTextContents();
  if (
    cards.length !== names.length ||
    cards.some((text, i) => text.replace(/^\s*文件名：/, "").trim() !== names[i])
  ) {
    throw Error("补传视频卡片的文件名、数量或集序已变化，已停止补传");
  }
}

export async function uploadDraftBatch(
  page: Page,
  uid: string,
  files: string[],
  declarations: number[],
  timeoutMs: number,
  recovery?: PinduoduoUploadRecovery,
  signal?: AbortSignal,
) {
  const names = repairUploadNames(uid, files, declarations);
  await page.goto(origin + "/home/creator/publish?uid=" + uid, { waitUntil: "domcontentloaded" });
  checkUploadAccount(page, uid);
  await preparePinduoduoUploadCards(page, files, declarations);
  await checkUploadCards(page, uid, names);
  const verification = await waitForPinduoduoVideoUploads(
    page,
    files,
    timeoutMs,
    undefined,
    signal,
    recovery,
  );
  if (verification.rejected) throw Error(verification.reasons.join("；"));
}

async function submit(page: Page, uid: string, path: string, body: Record<string, unknown>) {
  const start = Date.now();
  try {
    return await post(page, uid, path, body);
  } finally {
    await delay(Math.max(0, 10050 - (Date.now() - start)));
  }
}
// The caller has already checked the exact failed topic and the site's
// direct-delete permission. Never submit an offline or deletion application.
export async function deleteFailedTopic(page: Page, uid: string, topic: string) {
  const result = await submit(page, uid, "/mms/gaia/topic/delete", {
    anchor_uid: uid,
    topic_id: topic,
    source_type: 9,
  });
  if (result.result === false) return "reason" in result ? String(result.reason) : "平台未删除原剧";
}

const publishValue = z.union([
  z.string().regex(/^\S+$/),
  z.number().int().positive().transform(String),
]);
const repairPublishRequest = z.looseObject({
  uid: publishValue,
  feeds: z.array(
    z.looseObject({
      vid: publishValue,
      uid: publishValue.optional(),
      anchorDeclarationType: publishValue,
      desc: z.string().trim(),
    }),
  ),
});

// A normal repair must remain standalone. A rebuilt drama must bind every
// uploaded episode to exactly the new ID returned by the creation request.
function invalidFeedBinding(feed: Record<string, unknown>, topic?: string) {
  if (!topic) return hasPublishBinding(feed);
  const { topicId, ...rest } = feed;
  return (
    !(typeof topicId === "string" || Number.isSafeInteger(topicId)) ||
    String(topicId) !== topic ||
    hasPublishBinding(rest)
  );
}

function hasPublishBinding(item: Record<string, unknown>) {
  return Object.entries(item).some(
    ([field, value]) =>
      /^(topicId|shortPlayId|goods|goodsId|goodsIdList|activityId|scheduleTime|outVideoUrl)$/i.test(
        field.replace(/_/g, ""),
      ) && (Array.isArray(value) ? value.length > 0 : Boolean(value)),
  );
}

async function checkReadyToPublish(page: Page, uid: string, names: string[]) {
  await checkUploadCards(page, uid, names);
  if ((await countPinduoduoUploadedVideos(page, names)) !== names.length) {
    throw Error("补传视频尚未全部上传成功，已停止发布");
  }
}

export async function confirmDraftBatch(
  page: Page,
  uid: string,
  files: string[],
  declarations: number[],
) {
  const names = repairUploadNames(uid, files, declarations);
  await checkReadyToPublish(page, uid, names);
  const failure = await readPlatformUploadFailure(page, names);
  if (failure.rejected) throw Error(failure.reasons.join("；"));
  return names;
}

export async function publishBatch(
  page: Page,
  uid: string,
  files: string[],
  declarations: number[],
  before: () => Promise<void>,
  onReceipt?: (ids: string[]) => Promise<void>,
  expectedTopic?: string,
): Promise<string[]> {
  const names = await confirmDraftBatch(page, uid, files, declarations);
  await ensureVideoDescriptions(page, files);
  let submittedAt = 0;
  try {
    const ids = await publishAllUploadedVideos(
      page,
      () => {
        submittedAt = Date.now();
      },
      {
        beforeSend: async (body) => {
          const request = repairPublishRequest.safeParse(body).data;
          if (
            !request ||
            request.uid !== uid ||
            hasPublishBinding(request) ||
            request.feeds.length !== names.length ||
            new Set(request.feeds.map((feed) => feed.vid)).size !== names.length ||
            request.feeds.some(
              (feed, index) =>
                (feed.uid !== undefined && feed.uid !== uid) ||
                invalidFeedBinding(feed, expectedTopic) ||
                feed.anchorDeclarationType !== String(declarations[index]) ||
                feed.desc !== names[index].replace(/\.[^.]+$/, ""),
            )
          ) {
            throw Error("补传请求与账号、成片顺序或声明不符，或包含额外绑定，已拦截");
          }
          await checkReadyToPublish(page, uid, names);
          const failure = await readPlatformUploadFailure(page, names);
          if (failure.rejected) throw Error(failure.reasons.join("；"));
          await before();
          checkUploadAccount(page, uid);
        },
      },
    );
    // Persist the receipt immediately. The page still settles in the finally block.
    await onReceipt?.(ids);
    return ids;
  } finally {
    if (submittedAt) await delay(Math.max(0, 10_050 - (Date.now() - submittedAt)));
  }
}

export function replacementOrder(
  d: Topic,
  expected: string[],
  position: number,
  oldId: string,
  newId: string,
  missing = false,
) {
  if (
    !d.topic_cover ||
    !d.creator_type ||
    d.short_play_charge_vo?.charge ||
    d.charge ||
    d.schedule_time ||
    d.highlight_list?.length
  )
    throw Error("剧目信息不完整或含付费、定时、花絮配置");
  if (
    JSON.stringify(d.order) !== JSON.stringify(expected) ||
    d.order.length !== d.feeds_count ||
    d.order.includes(newId)
  )
    throw Error("集序已变化或补传视频已在剧中，请核对");
  const order = d.order.slice();
  const index = order.indexOf(oldId);
  const numbers = d.feed_list.map((feed) => boundWorkNumber(d.topic_title, feed.desc, feed.title));
  if (!missing) {
    if (
      index < 0 ||
      numbers[index] !== position ||
      numbers.indexOf(position) !== numbers.lastIndexOf(position)
    )
      throw Error("无法按原视频 ID 和作品名称确认集号，已停止替换");
    order[index] = newId;
    return order;
  }
  // A serious rejection can be absent from the topic. Never overwrite its neighbour.
  // Only insert into an unambiguous gap between the original numbered episodes.
  const next = numbers.findIndex((n) => n && n > position);
  const at = next < 0 ? numbers.length : next;
  if (
    index >= 0 ||
    !numbers.length ||
    numbers.some((n, i) => !n || (i < at ? n >= position : n <= position)) ||
    (at ? numbers[at - 1] !== position - 1 : position !== 1) ||
    (at < numbers.length && numbers[at] !== position + 1)
  )
    throw Error("该集不在短剧中，无法确认缺集位置，未覆盖相邻视频");
  order.splice(at, 0, newId);
  return order;
}
export async function editTopic(
  page: Page,
  uid: string,
  d: Topic,
  order: string[],
  version: string,
  ids: number[],
) {
  await submit(page, uid, "/mms/gaia/topic/edit", {
    anchor_uid: uid,
    topic_id: d.topic_id,
    title: d.topic_title,
    cover: d.topic_cover,
    topic_apply: d.topic_apply || {},
    feed_ids: order,
    source_type: 9,
    creator_type: d.creator_type,
    protocol_ver: version,
    video_protocol_ids: ids,
  });
  const check = await readTopic(page, uid, d.topic_id);
  if (
    check.topic_title !== d.topic_title ||
    check.topic_cover !== d.topic_cover ||
    check.feeds_count !== order.length || JSON.stringify(check.order) !== JSON.stringify(order)
  )
    throw Error("替换后回读不匹配，需核对");
}
