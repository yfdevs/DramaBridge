import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright";
import { z } from "zod";
import { PINDUODUO_MCN_ORIGIN } from "../shared/constants.js";
import { parsePinduoduoRead } from "../shared/read-response.js";
import type { Topic } from "./episode-api.js";
import {
  boundEpisodeNumber,
  boundWorkNumber,
  episodeNumber,
  resemblesEpisode,
} from "./episode-number.js";
import { requestPinduoduoPageApi } from "./page-api.js";
import { pinduoduoRepairId } from "./records.js";

const workPage = z.object({
  success: z.literal(true),
  result: z.object({
    total: z.number().int().nonnegative(),
    feeds: z.array(
      z.object({
        feedId: pinduoduoRepairId,
        title: z.string().nullish(),
        desc: z.string().nullish(),
        mediaUrl: z.string().nullish(),
        memo: z.string().nullish(),
        publishTime: z.number().int().nonnegative().nullish(),
        status: z.number().int().nullish(),
        liveStatus: z.number().int().nullish(),
      }),
    ),
  }),
});
export type WorkPage = z.infer<typeof workPage>["result"];
type Work = WorkPage["feeds"][number];
export async function findWork(
  page: Page,
  uid: string,
  feedId: string,
  time: number,
  status?: number,
  pages?: Map<string, WorkPage>,
  narrow = false,
) {
  const startTime = narrow
    ? Math.max(0, time - 60_000)
    : Math.floor((time + 28800000) / 86400000) * 86400000 - 28800000;
  const endTime = narrow ? time + 60_000 : startTime + 86399999;
  const seen = new Set<string>();
  for (let n = 1; ; n++) {
    const pageSize = 30;
    const key = [startTime, endTime, status, n].join("/");
    let data = pages?.get(key);
    if (!data) {
      if (n > 1) await delay(300);
      const reply = await requestPinduoduoPageApi(page, "/mms/backbone/mcn/video/query", {
        uid,
        queryType: 1,
        pageFrom: 602131,
        page: n,
        pageSize,
        startTime,
        endTime,
        status,
      });
      data = parsePinduoduoRead(workPage, reply.body, "读取作品第 " + n + " 页").result;
      pages?.set(key, data);
    }
    const { feeds, total } = data;
    for (const f of feeds) {
      if (seen.has(f.feedId)) throw Error("作品分页重复");
      seen.add(f.feedId);
      if (f.feedId === feedId) return f;
    }
    if (seen.size >= total) return;
    if (!feeds.length) throw Error("作品分页异常");
  }
}

type BoundFeed = Topic["feed_list"][number];

export async function searchWorks(page: Page, uid: string, title: string, status: 0 | 1 | 2 | 3) {
  const url = PINDUODUO_MCN_ORIGIN + "/home/creator/manage?uid=" + uid;
  const current = new URL(page.url());
  if (current.origin !== PINDUODUO_MCN_ORIGIN || !current.pathname.startsWith("/home/creator/") ||
      current.searchParams.getAll("uid").length !== 1 || current.searchParams.get("uid") !== uid)
    await page.goto(url, { waitUntil: "load" });
  const works = new Map<string, Work>();
  let total: number | undefined;
  // 3 is the search tab, not the status on an individual feed (e.g. 202 or 300).
  for (let n = 1; ; n++) {
    if (n > 1) await delay(250);
    const here = new URL(page.url());
    if (
      here.origin !== PINDUODUO_MCN_ORIGIN ||
      !here.pathname.startsWith("/home/creator/") ||
      here.searchParams.getAll("uid").length !== 1 ||
      here.searchParams.get("uid") !== uid
    )
      throw Error("作品管理账号已变化，请重新查询");
    const response = await requestPinduoduoPageApi(page, "/mms/backbone/mcn/video/query", {
      status,
      pageSize: status === 3 ? 5 : 30,
      page: n,
      pageFrom: 602131,
      queryType: 1,
      desc: title,
      uid,
    });
    const data = parsePinduoduoRead(
      workPage,
      response.body,
      "查询《" + title + "》作品第 " + n + " 页",
    ).result;
    total ??= data.total;
    if (total !== data.total) throw Error("作品总数已变化，请重新查询");
    for (const work of data.feeds) {
      if (works.has(work.feedId)) throw Error("作品分页重复，请重新查询");
      works.set(work.feedId, work);
    }
    if (works.size === total) return [...works.values()];
    if (!data.feeds.length || works.size > total) throw Error("作品分页不完整，请重新查询");
  }
}

function detailReason(feed: BoundFeed) {
  if (feed.reject_tip?.trim()) return feed.reject_tip.trim();
  if (feed.status === 3) return "作品失效";
  if (typeof feed.duration === "number" && feed.duration > 0 && feed.duration < 30000)
    return "时长不足 30 秒";
  return "";
}

export type EpisodeSource = {
  position: number;
  feedId: string;
  desc: string;
  status: number;
  reason: string;
  durationMs: number;
  publishTime: number;
  mediaUrl?: string | null;
  unbound: boolean;
  recut?: boolean;
};
type Problem = { feedId: string; desc: string; reason: string };

export function resolveEpisodes(detail: Topic, rejected: Work[], all: Work[], planned = 0,
  recuts: ReadonlyMap<string, number> = new Map()) {
  const title = detail.topic_title.trim();
  const bound = new Map(detail.feed_list.map((f) => [f.feed_id, f]));
  const failed = new Map(rejected.map((f) => [f.feedId, f]));
  const works = new Map(all.map((f) => [f.feedId, f]));
  const unresolved: Problem[] = [];
  const groups = new Map<number, EpisodeSource[]>();
  for (const feedId of new Set([...bound.keys(), ...failed.keys(), ...works.keys()])) {
    const feed = bound.get(feedId);
    const work = works.get(feedId);
    const rejection = failed.get(feedId);
    const reason =
      (rejection && (rejection.memo?.trim() || work?.memo?.trim())) ||
      (feed && detailReason(feed)) ||
      (rejection ? "作品管理未通过" : "");
    const names = [
      rejection?.desc,
      rejection?.title,
      work?.desc,
      work?.title,
      feed?.desc,
      typeof feed?.title === "string" ? feed.title : undefined,
    ].filter((s): s is string => !!s?.trim());
    const parse = feed ? boundEpisodeNumber : episodeNumber;
    const parsed = names
      .map((name) => ({ name, number: parse(title, name) }))
      .filter((x) => x.number);
    const position = parsed[0]?.number;
    const desc = parsed[0]?.name ?? names[0] ?? "";
    if (!position || parsed.some((x) => x.number !== position) || (planned && position > planned)) {
      if (reason && (feed || !names.length || names.some((n) => resemblesEpisode(title, n)))) {
        unresolved.push({
          feedId,
          desc,
          reason: !position
            ? "作品名称缺少明确集号"
            : planned && position > planned
              ? "集号超出计划集数"
              : "同一视频的集号不一致",
        });
      }
      continue;
    }
    const group = groups.get(position) ?? [];
    group.push({
      feedId,
      desc,
      position,
      reason,
      unbound: !feed,
      status: rejection?.status ?? work?.status ?? feed?.status ?? 0,
      durationMs: typeof feed?.duration === "number" ? feed.duration : 0,
      publishTime: rejection?.publishTime || work?.publishTime || feed?.publish_time || 0,
      mediaUrl: rejection?.mediaUrl || work?.mediaUrl || feed?.media_url,
    });
    groups.set(position, group);
  }

  const sources: EpisodeSource[] = [];
  const duplicates: number[] = [];
  for (const [position, candidates] of groups) {
    // A bound ID identifies this production. For missing IDs, a newer successful
    // upload can supersede an old rejection even if neither ID is in the topic.
    const inTopic = candidates.filter((c) => !c.unbound);
    const pool = inTopic.length ? inTopic : candidates;
    const sorted = pool.sort((a, b) => b.publishTime - a.publishTime);
    const first = sorted[0]!;
    if (
      inTopic.length > 1 ||
      (sorted.length > 1 &&
        (sorted[1]!.publishTime === first.publishTime || sorted.some((c) => !c.publishTime)))
    ) {
      duplicates.push(position);
      for (const candidate of pool.filter((c) => c.reason)) {
        unresolved.push({
          feedId: candidate.feedId,
          desc: candidate.desc,
          reason: "第 " + position + " 集有多条作品，无法确定原片",
        });
      }
      continue;
    }
    if (first.unbound && !first.reason) {
      // An approved standalone upload hides the older rejection in the list.
      // A reviewed recut may still target that exact rejection in a verified gap.
      const requested = pool.filter(c => c.reason && failed.has(c.feedId) &&
        recuts.get(c.feedId) === position);
      if (requested.length === 1) sources.push({ ...requested[0]!, recut: true });
      continue;
    }
    sources.push(first);
  }
  sources.sort((a, b) => a.position - b.position);
  const count = Math.max(
    planned,
    detail.feeds_count,
    detail.order.length,
    sources[sources.length - 1]?.position ?? 0,
  );
  return { ...detail, sources, count, unresolved, duplicates };
}

export type RepairDrama = ReturnType<typeof resolveEpisodes>;

export async function readEpisodeWorks(page: Page, uid: string, detail: Topic, planned = 0,
  recuts?: ReadonlyMap<string, number>) {
  const title = detail.topic_title.trim();
  if (!title) throw Error("剧名为空，无法核对作品");
  const rejected = await searchWorks(page, uid, title, 3);
  const ids = new Set(detail.order);
  const rejectedIds = new Set(rejected.map((f) => f.feedId));
  const needAll =
    rejected.some((f) => !ids.has(f.feedId) || !f.mediaUrl) ||
    detail.feed_list.some(
      (f) =>
        detailReason(f) &&
        !rejectedIds.has(f.feed_id) &&
        (!f.media_url || !boundWorkNumber(title, f.desc, f.title)),
    );
  const all = needAll ? await searchWorks(page, uid, title, 0) : [];
  // Untitled topic rows cannot be found by a title filter. Cross-check only
  // their exact IDs on the publication day before declaring them unresolved.
  const cache = new Map<string, WorkPage>();
  for (const feed of detail.feed_list) {
    if (!detailReason(feed) || !feed.publish_time || boundWorkNumber(title, feed.desc, feed.title))
      continue;
    const known = [...rejected, ...all].find((item) => item.feedId === feed.feed_id);
    if (known && (boundEpisodeNumber(title, known.desc) || boundEpisodeNumber(title, known.title)))
      continue;
    for (const [status, narrow] of [
      [3, true],
      [0, true],
      [3, false],
      [0, false],
    ] as const) {
      const match = await findWork(
        page,
        uid,
        feed.feed_id,
        feed.publish_time,
        status,
        cache,
        narrow,
      );
      if (!match) continue;
      if (!(boundEpisodeNumber(title, match.desc) || boundEpisodeNumber(title, match.title))) {
        if (!known) all.push(match);
        // The site returned the exact ID but did not supply an episode name.
        // Repeating the same lookup over a wider date range cannot change its title.
        break;
      }
      if (known) Object.assign(known, match);
      else if (status === 3) rejected.push(match);
      else all.push(match);
      break;
    }
  }
  return resolveEpisodes(detail, rejected, all, planned, recuts);
}

// A work can have its description hidden in a collection while the creator
// can still see it on the individual work page. Query only IDs in this topic.
export async function workDetail(page: Page, uid: string, feedId: string) {
  const result = await requestPinduoduoPageApi(page, "/mms/backbone/mcn/video/detail", {
    feedId,
    uid,
  });
  const schema = z.object({
    success: z.literal(true),
    result: z.object({
      feedId: pinduoduoRepairId.nullish(),
      title: z.string().nullish(),
      desc: z.string().nullish(),
    }),
  });
  const work = schema.safeParse(result.body).data?.result;
  if (!work || (work.feedId && work.feedId !== feedId)) return;
  return { title: work.title ?? "", desc: work.desc ?? "" };
}

export async function bindingSummary(
  page: Page,
  uid: string,
  drama: RepairDrama,
  records: Iterable<{
    feedId: string;
    newId?: string;
    position: number;
    time: number;
    stage: string;
  }>,
) {
  const title = drama.topic_title;
  const works = new Map((await searchWorks(page, uid, title, 0)).map((w) => [w.feedId, w]));
  const bound = [];
  for (const feed of drama.feed_list) {
    const feedId = feed.feed_id;
    const work = works.get(feedId);
    const detail =
      !boundWorkNumber(title, feed.desc, feed.title) &&
      !boundWorkNumber(title, work?.desc, work?.title)
        ? await workDetail(page, uid, feedId)
        : undefined;
    const names = [
      ...new Set(
        [feed.desc, feed.title, work?.desc, work?.title, detail?.desc, detail?.title].filter(
          (name): name is string => typeof name === "string" && !!name.trim(),
        ),
      ),
    ];
    const numbers = [
      ...new Set(names.map((name) => boundEpisodeNumber(title, name)).filter(Boolean)),
    ];
    bound.push({
      feedId,
      names,
      position: numbers.length === 1 ? numbers[0] : undefined,
      conflict: numbers.length > 1,
      status: feed.status,
      published: feed.publish_time,
      durationMs: typeof feed.duration === "number" ? feed.duration : undefined,
    });
  }
  const uploads = [];
  const pages = new Map<string, WorkPage>();
  for (const { feedId, position, newId, time, stage } of records) {
    if (!newId) continue;
    const work =
      works.get(newId) ??
      (await findWork(page, uid, newId, time, stage === "rejected" ? 3 : 1, pages));
    uploads.push({
      feedId,
      position,
      newId,
      bound: drama.order.includes(newId),
      title: work?.title,
      desc: work?.desc,
      status: work?.status,
      published: work?.publishTime,
      uploadedPosition: boundWorkNumber(title, work?.desc, work?.title),
    });
  }
  const known = new Set([...drama.order, ...uploads.map((u) => u.newId)]);
  const other = [...works.values()]
    .filter(
      (w) =>
        !known.has(w.feedId) && (episodeNumber(title, w.desc) || episodeNumber(title, w.title)),
    )
    .map((w) => ({
      feedId: w.feedId,
      title: w.title,
      desc: w.desc,
      status: w.status,
      published: w.publishTime,
    }));
  return { bound, uploads, other };
}

export function unresolvedWorks(
  drama: RepairDrama,
  records: Iterable<{ feedId: string; newId?: string; stage: string }>,
) {
  // A past confirmed upload is evidence only for this exact original ID.
  // Never transfer its old positional label to a different video.
  const finished = new Set(
    [...records]
      .filter((r) => r.newId && ["approved", "replaced"].includes(r.stage))
      .map((r) => r.feedId),
  );
  return drama.unresolved.filter((item) => !finished.has(item.feedId));
}

export function issueHold(issues: Problem[]) {
  const first = issues[0];
  if (!first) return;
  return (
    issues.length +
    " 条问题作品需核对，" +
    first.reason +
    "（" +
    (first.desc || first.feedId) +
    "）。已暂停整剧补传"
  );
}

export function assertResolved(drama: RepairDrama, issues = drama.unresolved) {
  const hold = issueHold(issues);
  if (hold) throw Error("《" + drama.topic_title + "》有 " + hold);
}
