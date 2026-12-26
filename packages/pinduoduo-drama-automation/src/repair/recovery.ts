import { recoverPendingBindings } from "./pending-bindings.js";
import { join } from "node:path";
import type { Page } from "playwright";
import { appendEntries, episodeRecords, handoffEpisode, hasCreation400, rejectedCreationTitle, type Entry } from "./episode-journal.js";
import { PinduoduoReadError } from "../shared/read-response.js";
import { expectedOrder } from "./episode-batch.js";
import { readNamedTopic, readTopic, exactTopics, audit, type Topic } from "./episode-api.js";
import { searchWorks, type RepairDrama } from "./episode-works.js";
import { boundWorkNumber } from "./episode-number.js";
import { readRebuild, saveRebuild, startedDeletion } from "./rebuild-log.js";
import { restoreStagedDrama } from "./rebuild-media.js";
import { verifyCreatedEpisodes, awaitingTopicSync, verifyCatalogAfterDelete } from "./rebuild-publish.js";
import { checkFailedDrama, type CatalogDrama } from "./rebuild.js";
import type { RebuildState } from "./rebuild-log.js";

// Only replace rejected IDs from this exact final publishing batch. The works
// list can contain several generations of the same title and episode number.
export function pendingRecuts(state: RebuildState, detail: Topic, issues: NonNullable<Entry["recoveryIssues"]>,
  edits: Entry[], successors: ReadonlyMap<string, string> = new Map()) {
  if (!issues.length || state.phase !== "publishing" || state.bindingIntent ||
      !state.pendingIds || detail.topic_id !== state.newTopic || detail.topic_title !== state.title ||
      state.publishedIds.length + state.pendingIds.length !== state.count ||
      state.pendingIds.length !== state.pendingCount || edits.length !== issues.length ||
      new Set(issues.map(i => i.position)).size !== issues.length ||
      new Set(issues.map(i => i.feedId)).size !== issues.length) return;
  const mapping = new Map<string, string>();
  for (const issue of issues) {
    let source = issue.feedId;
    const seen = new Set<string>();
    while (successors.has(source)) {
      if (seen.has(source)) return;
      seen.add(source);
      source = successors.get(source)!;
      if (state.pendingIds.includes(source) || state.publishedIds.includes(source) || detail.order.includes(source)) return;
    }
    const edit = edits.find(e => e.feedId === source);
    if (issue.topic !== state.newTopic || !state.pendingIds.includes(issue.feedId) ||
        detail.order.includes(issue.feedId) || !edit || edit.title !== state.title ||
        edit.position !== issue.position || edit.position <= state.publishedIds.length ||
        edit.position > state.count || edit.count !== state.count ||
        edit.stage !== "approved" || !edit.unbound || !edit.newId || edit.versionConflict ||
        !edit.sha || edit.editPlanSha !== edit.sha || !edit.editPlan?.trim() ||
        !edit.declaration || edit.auditStatus === 2 || edit.time <= state.updatedAt ||
        state.pendingIds.includes(edit.newId) || state.publishedIds.includes(edit.newId) ||
        detail.order.includes(edit.newId)) return;
    mapping.set(issue.feedId, edit.newId);
  }
  if (new Set(mapping.values()).size !== issues.length) return;
  return { ...state, pendingIds: state.pendingIds.map(id => mapping.get(id) ?? id) };
}

// A rejected member of the last rebuild batch can be recut on the new topic.
// Only a completed insertion at the exact gap may supersede that receipt.
export function reconcileRebuiltInsertions(state: RebuildState, detail: Topic, parents: Entry[], edits: Entry[]) {
  const pending = state.pendingIds;
  if (!pending || !state.newTopic || state.phase !== "publishing" || state.newTopic !== detail.topic_id ||
      state.title !== detail.topic_title || state.count !== detail.order.length ||
      pending.length + state.publishedIds.length !== state.count || pending.length !== state.pendingCount ||
      state.publishedIds.some((id, i) => detail.order[i] !== id) ||
      new Set(detail.order).size !== state.count) return state;
  const missing = pending.filter(id => !detail.order.includes(id));
  const inserted = detail.order.slice(state.publishedIds.length).filter(id => !pending.includes(id));
  if (!missing.length || missing.length !== inserted.length) return state;
  const replacements = new Map<string, string>();
  for (const old of missing) {
    const positions = new Set(parents.flatMap(ep => ep.recoveryIssues ?? [])
      .filter(issue => issue.topic === state.newTopic && issue.feedId === old).map(issue => issue.position));
    const [position] = positions;
    if (positions.size !== 1 || !position) return state;
    const id = detail.order[position - 1];
    const matches = edits.filter(e => e.position === position && e.title === state.title);
    const edit = matches[0];
    if (!id || !inserted.includes(id) || matches.length !== 1 || !edit ||
        edit.stage !== "replaced" || !edit.unbound || edit.insertedAt !== position - 1 ||
        edit.newId !== id || edit.count !== state.count || edit.time <= state.updatedAt ||
        !edit.sha || edit.editPlanSha !== edit.sha || !edit.editPlan?.trim() ||
        parents.some(e => e.position === position && e.sha === edit.sha) ||
        JSON.stringify(edit.order) !== JSON.stringify(detail.order.filter(v => !inserted.includes(v)))) return state;
    replacements.set(old, id);
  }
  if (new Set(replacements.values()).size !== inserted.length) return state;
  return { ...state, pendingIds: pending.map(id => replacements.get(id) ?? id) };
}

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
  if (rebuild && (rebuild.uid !== uid || rebuild.topic !== topic || rebuild.title !== entries[0]!.title))
    throw Error("重建记录与当前账号或剧目不一致，停止自动恢复");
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
    if (rejectedCreationTitle(failed))
      return finish("waiting", "平台拒绝原剧名，保留任务，禁止原名重试");
    if (rebuild.creationRetried && !rebuild.newTopic && rebuild.phase === "deleted" &&
        failed.some(ep => ep.note?.includes("PINDUODUO_DRAMA_CREATE_REJECTED")))
      return finish("waiting", "重试建剧被平台拒绝，请核对平台拒因后处理");
    if (!rebuild.newTopic && rebuild.phase === "creating") {
      const matches = await exactTopics(page, uid, rebuild.title, true);
      if (matches.size) return finish("waiting", `发现同名剧（${[...matches.keys()].join("、")}），缺少对应创建回执，禁止重复创建`);
      const startedAt = rebuild.creationCheck?.startedAt ?? rebuild.updatedAt;
      if (rebuild.creationRetried || !await hasCreation400(journal, failed, startedAt))
        return finish("waiting", rebuild.creationRetried ? "已重试一次，仍无新剧 ID，请人工核对，禁止重复创建" :
          "未保存明确创建回执，无法确认请求失败，禁止重复创建");
      if (failed.length !== entries.length || failed.some(ep => !ep.allowRebuild || !ep.sha || !ep.declaration || ep.newId))
        return finish("waiting", "重建授权或验收版本不完整，暂停建剧");
      // A 400 alone cannot resolve a lost receipt. Check the original and the
      // complete catalog on separate worker passes before allowing one retry.
      try {
        await readTopic(page, uid, topic);
        return finish("waiting", "原剧仍可查询，禁止重复创建");
      } catch (error) {
        if (!(error instanceof PinduoduoReadError && error.code === "300015")) throw error;
      }
      await verify();
      if (JSON.stringify(await readRebuild(dir)) !== JSON.stringify(rebuild) ||
          JSON.stringify([...(await episodeRecords(journal)).values()]) !== JSON.stringify(entries))
        throw Error("核对期间任务发生变化，取消恢复");
      if (!rebuild.creationCheck) {
        await saveRebuild(dir, { ...rebuild, creationCheck: { startedAt, emptyAt: Date.now() } });
        return finish("waiting", "建剧返回 HTTP 400，原剧已不存在，未找到同名剧。下一轮复核后最多重试一次");
      }
      if (Date.now() - rebuild.creationCheck.emptyAt < 120_000)
        return finish("waiting", "正等待平台目录同步，稍后再次核对建剧结果");
      await saveRebuild(dir, { ...rebuild, phase: "deleted", creationRetried: true, creationCheck: undefined });
    }
    if (rebuild.phase === "deleting") {
      await verifyCatalogAfterDelete(page, rebuild);
      await verify();
      await saveRebuild(dir, { ...rebuild, phase: "deleted" });
    }
    if (rebuild.phase === "publishing") {
      let detail = await readNamedTopic(page, uid, rebuild.newTopic!);
      let receipts = rebuild;
      let stage: Awaited<ReturnType<typeof restoreStagedDrama>> | undefined;
      if (awaitingTopicSync(detail, rebuild)) {
        const receiptIds = new Set(rebuild.pendingIds!);
        const rejected = (await searchWorks(page, uid, rebuild.title, 3)).filter(work => receiptIds.has(work.feedId));
        const issues = rejected.map(work => {
          const position = boundWorkNumber(rebuild.title, work.desc, work.title);
          if (!position || position > rebuild.count) throw Error("未通过的发布回执缺少明确集号，禁止猜测");
          return { feedId: work.feedId, position, topic: rebuild.newTopic!, reason: work.memo?.trim() || "作品管理未通过，平台未返回详细拒因" };
        });
        const child = join(root, accountKey, uid, rebuild.newTopic!, "history.jsonl");
        const successors = new Map<string, string>();
        const edits = issues.length ? [...(await episodeRecords(child, successors)).values()] : [];
        if (issues.length) {
          const revised = pendingRecuts(rebuild, detail, issues, edits, successors);
          if (!revised) return finish("editing", issues.map(ep => `第 ${ep.position} 集：${ep.reason}`).join("；") + "。请核对对应新版成片及审核状态，不重传原版本。", issues);
          const item = (await exactTopics(page, uid, rebuild.title)).get(rebuild.newTopic!);
          if (!item || ![0, 1, 3].includes(item.status) || item.count !== rebuild.count)
            throw Error("重建剧当前状态或集数不匹配，未提交绑定");
          receipts = revised;
        }
        stage = await restoreStagedDrama(dir, rebuild, new Map(entries.map(ep => [ep.position, ep])));
        const result = await recoverPendingBindings({ page, uid, detail, state: receipts, stage,
          works: await searchWorks(page, uid, rebuild.title, 0), verify,
          intent: async bindingIntent => {
            if (JSON.stringify(await readRebuild(dir)) !== JSON.stringify(rebuild)) throw Error("重建记录已变化，取消自动绑定");
            if (edits.length) {
              const latest = [...(await episodeRecords(child)).values()];
              if (JSON.stringify(latest) !== JSON.stringify(edits) ||
                  edits.some(e => bindingIntent.order[e.position - 1] !== e.newId) ||
                  JSON.stringify(bindingIntent.order.filter(id => detail.order.includes(id))) !== JSON.stringify(detail.order))
                throw Error("新版回执或平台已有集序变化，取消绑定");
            }
            await saveRebuild(dir, { ...receipts, bindingIntent });
            if (edits.length) await appendEntries(child, edits.map(e => ({
              ...e, stage: "replacing", replacementTargetOrder: bindingIntent.order,
            })));
          },
        });
        if (result.issues) return finish("editing", result.note, result.issues);
        if (!result.detail) return finish("waiting", result.note);
        detail = result.detail;
        if (edits.length) {
          const latest = await episodeRecords(child);
          if (!confirmedReplacement(detail, latest)) throw Error("新版整剧绑定待核对，禁止重复提交");
          await appendEntries(child, [...latest.values()].filter(e => e.stage === "replacing").map(e => ({
            ...e, stage: "replaced", insertedAt: e.position - 1, note: undefined,
          })));
        }
      }
      stage ??= await restoreStagedDrama(dir, rebuild, new Map(entries.map(ep => [ep.position, ep])));
      if (receipts === rebuild && rebuild.newTopic && rebuild.pendingIds?.some(id => !detail.order.includes(id)) &&
          entries.some(ep => ep.recoveryIssues?.length)) {
        const child = join(root, accountKey, uid, rebuild.newTopic, "history.jsonl");
        receipts = reconcileRebuiltInsertions(rebuild, detail, entries, [...(await episodeRecords(child)).values()]);
      }
      const publishedIds = verifyCreatedEpisodes(detail, receipts, stage);
      await verify();
      const saved = await readRebuild(dir);
      if (JSON.stringify(saved) !== JSON.stringify(rebuild) && (!saved?.bindingIntent ||
          JSON.stringify(saved.bindingIntent.order) !== JSON.stringify(publishedIds) ||
          saved.newTopic !== rebuild.newTopic || saved.batchKey !== rebuild.batchKey))
        throw Error("核对期间重建记录已变化，请重新读取");
      await saveRebuild(dir, { ...rebuild, phase: "verifying", publishedIds, pendingCount: undefined, pendingIds: undefined, bindingIntent: undefined });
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
  if (!failed.length) return finish("resumed", "本批发布回执和完整绑定已核对，后台继续原重建任务。");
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
