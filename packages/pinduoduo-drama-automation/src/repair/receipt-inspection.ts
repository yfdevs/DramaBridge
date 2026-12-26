import { createHash } from "node:crypto";
import type { Page } from "playwright";
import { readNamedTopic } from "./episode-api.js";
import { matchPublishedBatch } from "./episode-batch.js";
import { appendEntries, episodeRecords } from "./episode-journal.js";
import { boundWorkNumber } from "./episode-number.js";
import { searchWorks } from "./episode-works.js";
import { readRebuild } from "./rebuild-log.js";

export async function inspectBoundVideos(page: Page, uid: string, topic: string) {
  const detail = await readNamedTopic(page, uid, topic);
  return { uid, topic, title: detail.topic_title, count: detail.feeds_count,
    videos: detail.feed_list.map(feed => ({
      position: boundWorkNumber(detail.topic_title, feed.desc, feed.title),
      feedId: feed.feed_id, publishedAt: feed.publish_time, status: feed.status,
      reason: feed.reject_tip ?? undefined,
    })) };
}

export async function inspectRepairReceipts(page: Page, uid: string, topic: string, dir: string,
  journal: string, verify: () => Promise<void>, confirmation?: { time: number; revision: string }) {
  const records = await episodeRecords(journal);
  const entries = [...records.values()];
  const title = entries[0]?.title;
  if (!title || entries.some(e => e.title !== title)) throw Error("改剧任务不存在或剧名不一致");
  const rebuild = await readRebuild(dir);
  if (rebuild && (rebuild.uid !== uid || rebuild.topic !== topic || rebuild.title !== title))
    throw Error("重建记录与当前任务不一致");
  const works = await searchWorks(page, uid, title, 0);
  const times = [...new Set(entries.filter(e => e.stage === "sending").map(e => e.time))];
  const batches = times.map(time => {
    try {
      const matched = matchPublishedBatch(records, time, works);
      const members = matched.map(({ position, feedId, newId, sha }) => ({ position, feedId, newId, sha }));
      const revision = createHash("sha256").update(JSON.stringify({ uid, topic, title, time, members })).digest("hex");
      return { time, revision, members, matched };
    } catch (error) {
      return { time, reason: error instanceof Error ? error.message : String(error) };
    }
  });
  if (confirmation) {
    const batch = batches.find(b => b.time === confirmation.time && b.revision === confirmation.revision);
    if (!batch?.matched || rebuild) throw Error("补传回执不唯一、已变化或处于重建中，停止确认");
    await verify();
    if (JSON.stringify([...await episodeRecords(journal)]) !== JSON.stringify([...records]) || await readRebuild(dir))
      throw Error("补传记录已变化，重新核对");
    await appendEntries(journal, batch.matched);
    return { uid, topic, stage: "accepted", members: batch.members };
  }
  const known = new Set(entries.flatMap(e => [e.feedId, e.newId]));
  return { uid, topic, title, phase: rebuild?.phase, newTopic: rebuild?.newTopic,
    batches: batches.map(({ time, reason, revision, members }) =>
      ({ time, reason, revision: rebuild ? undefined : revision, members })),
    works: works.filter(w => known.has(w.feedId)).map(({ feedId, status, publishTime, memo }) =>
      ({ feedId, status, publishTime, memo })) };
}
