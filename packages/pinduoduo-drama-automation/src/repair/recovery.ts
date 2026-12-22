import { join } from "node:path";
import type { Page } from "playwright";
import { appendEntries, episodeRecords, handoffEpisode, type Entry } from "./episode-journal.js";
import { expectedOrder } from "./episode-batch.js";
import { readNamedTopic, exactTopics, audit, type Topic } from "./episode-api.js";
import { searchWorks, type RepairDrama } from "./episode-works.js";
import { boundWorkNumber } from "./episode-number.js";
import { readRebuild, saveRebuild, startedDeletion } from "./rebuild-log.js";
import { restoreStagedDrama } from "./rebuild-media.js";
import { verifyCreatedEpisodes, awaitingTopicSync, verifyCatalogAfterDelete } from "./rebuild-publish.js";
import { checkFailedDrama, type CatalogDrama } from "./rebuild.js";

// A successful edit can lose its response. Confirm the entire intended order,
// including untouched videos; the presence of a new ID alone is insufficient.
export function confirmedReplacement(detail: Topic, records: Map<string, Entry>) {
  const replacing = [...records.values()].filter(ep => ep.stage === "replacing");
  if (!replacing.length || replacing.some(ep => !ep.newId || ep.title !== detail.topic_title)) return false;
  let intended = replacing[0]!.replacementTargetOrder;
  if (!intended) {
    if (replacing.some(ep => ep.unbound)) return false;
    intended = expectedOrder(replacing[0]!, records);
    for (const ep of replacing) {
      if (JSON.stringify(expectedOrder(ep, records)) !== JSON.stringify(expectedOrder(replacing[0]!, records))) return false;
      const at = intended.indexOf(ep.feedId);
      if (at < 0) return false;
      intended[at] = ep.newId!;
    }
  }
  return intended.length === detail.feeds_count && new Set(intended).size === intended.length &&
    JSON.stringify(intended) === JSON.stringify(detail.order) &&
    replacing.every(ep => (!ep.replacementTargetOrder || JSON.stringify(ep.replacementTargetOrder) === JSON.stringify(intended)) &&
      !detail.order.includes(ep.feedId) && detail.feed_list.some(feed => feed.feed_id === ep.newId &&
        boundWorkNumber(ep.title, feed.desc, typeof feed.title === "string" ? feed.title : undefined) === ep.position));
}

export async function recoverRepairTask(args: {
  page: Page; root: string; accountKey: string; uid: string; topic: string;
  verify: () => Promise<void>; readLive: () => Promise<CatalogDrama>;
  identifyBlanks: (drama: RepairDrama) => Promise<{ total: number; matched: number }>;
}) {
  const { page, root, accountKey, uid, topic, verify, readLive } = args;
  const dir = join(root, accountKey, uid, topic), journal = join(dir, "history.jsonl");
  const records = await episodeRecords(journal), entries = [...records.values()];
  if (!entries.length) throw Error("未找到改剧任务");
  await verify();
  const finish = async (state: Entry["recoveryState"], note: string, issues?: Entry["recoveryIssues"]) => {
    await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({
      ...ep, recoveryCheckedAt: Date.now(), recoveryState: state, recoveryNote: note, recoveryIssues: issues,
    })));
    return { state, note, issues };
  };
  if (entries.some(ep => ep.stage === "replacing")) {
    const live = await readNamedTopic(page, uid, topic);
    if (!confirmedReplacement(live, records))
      return finish("waiting", "替换请求结果尚未与完整目标集序一致，后台继续核对，不重复提交。");
    await verify();
    await appendEntries(journal, entries.filter(ep => ep.stage === "replacing").map(ep => ({
      ...ep, stage: "replaced", note: undefined, insertedAt: ep.unbound ? live.order.indexOf(ep.newId!) : undefined,
    })));
    return finish("confirmed", "平台已完成替换，完整集序和视频 ID 已核对。");
  }
  const rebuild = await readRebuild(dir);
  const failed = entries.filter(ep => ep.stage === "upload_failed");
  const rejected = entries.filter(ep => ep.stage === "rejected" && ep.newId);
  if (rejected.length && !startedDeletion(rebuild)) {
    const issues: NonNullable<Entry["recoveryIssues"]> = [];
    for (const ep of rejected) {
      const result = await audit(page, uid, ep.newId!, ep.time, ep);
      await appendEntries(journal, [{ ...ep, ...result }]);
      if (result.stage === "rejected") issues.push({
        feedId: ep.newId!, position: ep.position, topic, reason: result.note,
      });
    }
    return issues.length
      ? finish("editing", issues.map(ep => `第 ${ep.position} 集：${ep.reason}`).join("；"), issues)
      : finish("resumed", "已重新核对平台审核状态，自动继续审核和替换。");
  }
  if (rebuild && startedDeletion(rebuild)) {
    if (!rebuild.newTopic && rebuild.phase === "creating") {
      const matches = await exactTopics(page, uid, rebuild.title, true);
      return finish("waiting", `已自动查询含下架记录的同名剧，找到 ${matches.size} 部` +
        (matches.size ? `（${[...matches.keys()].join("、")}）` : "") +
        "。旧创建请求未保存明确回执，不能据此确认请求失败，禁止重复创建；后台继续核对。");
    }
    if (rebuild.phase === "deleting") {
      await verifyCatalogAfterDelete(page, rebuild);
      await verify();
      await saveRebuild(dir, { ...rebuild, phase: "deleted" });
    }
    if (rebuild.phase === "publishing") {
      const detail = await readNamedTopic(page, uid, rebuild.newTopic!);
      if (awaitingTopicSync(detail, rebuild)) {
        const missing = new Set(rebuild.pendingIds!.filter(id => !detail.order.includes(id)));
        const rejected = (await searchWorks(page, uid, rebuild.title, 3)).filter(work => missing.has(work.feedId));
        const issues = rejected.map(work => {
          const position = boundWorkNumber(rebuild.title, work.desc, work.title);
          if (!position || position > rebuild.count) throw Error("未通过的发布回执缺少明确集号，禁止猜测");
          return { feedId: work.feedId, position, topic: rebuild.newTopic!, reason: work.memo?.trim() || "作品管理未通过，平台未返回详细拒因" };
        });
        if (issues.length) return finish("editing", issues.map(ep => `第 ${ep.position} 集：${ep.reason}`).join("；") + "。交给 Codex 剪辑复看，不重传原版本。", issues);
        return finish("waiting", `发布回执已保留，当前绑定 ${detail.order.length} 集，后台继续核对同步，不重复发布。`);
      }
      const stage = await restoreStagedDrama(dir, rebuild, new Map(entries.map(ep => [ep.position, ep])));
      const publishedIds = verifyCreatedEpisodes(detail, rebuild, stage);
      await verify();
      await saveRebuild(dir, { ...rebuild, phase: "verifying", publishedIds, pendingCount: undefined, pendingIds: undefined });
    }
  } else if (failed.length) {
    const live = await readLive();
    if (live.catalog.status === 2) checkFailedDrama(live, topic);
    else return finish("waiting", "补传失败原因尚未确认为可重试的技术故障，后台保留原回执，避免重复发布。");
  } else {
    const live = await readLive();
    const result = await args.identifyBlanks(live);
    if (result.total !== result.matched) return finish("waiting", `自动核对空白作品 ${result.matched} / ${result.total} 条，未唯一匹配的集号保留等待内容核对。`);
    await appendEntries(journal, entries.map(ep => ({ ...ep, note: undefined, automationCheckedAt: 0 })));
    return finish("resumed", "空白作品已与全集母版逐一核对，自动继续补缺和替换。");
  }
  if (!failed.length) return finish("waiting", "当前没有待恢复的失败批次。");
  if (failed.some(ep => ep.allowRebuild !== true || !ep.sha || !ep.declaration))
    return finish("waiting", "缺少原版本验收、声明或重建授权，保留进度。");
  // The existing handoff validates every accepted file and keeps the checkpoint.
  // The upload workflow resumes only after its own account/manifest checks.
  for (const ep of failed) await handoffEpisode(root, {
    accountKey, uid, topic, feedId: ep.feedId, position: ep.position,
    sha: ep.sha, declaration: ep.declaration, allowRebuild: true,
  }, true);
  return finish("resumed", "历史回执和验收版本已核对，自动从已确认进度继续重建。");
}
