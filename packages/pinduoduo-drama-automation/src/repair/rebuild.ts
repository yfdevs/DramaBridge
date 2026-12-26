import { createHash } from "node:crypto";
import type { Page } from "playwright";
import { join } from "node:path";
import { acceptedVideo } from "./episode-media.js";
import { PINDUODUO_MCN_ORIGIN as origin } from "../shared/constants.js";
import { deleteFailedTopic, exactTopics, type CatalogItem } from "./episode-api.js";
import { verifyBatch, type uploadDramaBatch } from "./episode-batch.js";
import { appendEntries, checkBatch, episodeRecords, matchesOriginalEpisode, type Entry } from "./episode-journal.js";
import { assertResolved, type RepairDrama } from "./episode-works.js";
import { readRebuild, saveRebuild, startedDeletion, type RebuildState } from "./rebuild-log.js";
import { restoreStagedDrama, stageFullDrama, type RebuildResources } from "./rebuild-media.js";
import { publishRebuiltDrama, verifyCatalogAfterDelete } from "./rebuild-publish.js";
import { assertPinduoduoPublishAllowed } from "../app/publish-blocker.js";

export type CatalogDrama = RepairDrama & { catalog: CatalogItem };
type Upload = Parameters<typeof uploadDramaBatch>[0];
type RebuildOptions = Omit<Upload, "drama" | "readLive"> & {
  topic: string;
  page: Page;
  resources: RebuildResources;
  original?: CatalogDrama;
  readLive: () => Promise<CatalogDrama>;
};

export function blocksSupplement(detail: Pick<CatalogDrama, "short_play_audit_status">) {
  return detail.short_play_audit_status === 2 || detail.short_play_audit_status === 4;
}

// The failed catalog tab uses 2 for both cases. A distribution rejection
// additionally needs an explicit whole-drama rejection, never detail code 4 alone.
function confirmsFailure(catalog: CatalogItem, detailStatus: number | null | undefined) {
  return (
    catalog.status === 2 &&
    (detailStatus === 2 ||
      (detailStatus === 4 &&
        [catalog.tip, catalog.failure].some(
          (tip) =>
            typeof tip === "string" && /(?:短剧内违规视频占比较高|与站内已有短剧重复)[，,]\s*全剧不予分发/.test(tip),
        )))
  );
}

export function checkFailedDrama(drama: CatalogDrama, topic: string) {
  const { catalog } = drama;
  if (
    catalog.topic !== topic ||
    drama.topic_id !== topic ||
    catalog.title !== drama.topic_title ||
    !confirmsFailure(catalog, drama.short_play_audit_status)
  )
    throw Error("原剧 ID 或审核失败状态无法确认，禁止删除和补传");
  if (
    !catalog.canDelete ||
    drama.charge ||
    drama.short_play_charge_vo?.charge ||
    drama.schedule_time ||
    drama.highlight_list?.length
  )
    throw Error("平台未允许直接删除，或原剧含付费、定时或花絮配置，已保留原剧");
  if (
    !catalog.count ||
    catalog.count !== drama.count ||
    !drama.order.length ||
    drama.order.length !== drama.feeds_count
  )
    throw Error("原剧计划集数或视频清单不完整，已保留原剧");
  assertResolved(drama);
  if (drama.duplicates.length) throw Error("原剧存在重复集号，已保留原剧");
}

function editedRows(records: Map<string, Entry>, title: string, count: number) {
  const edits = new Map<number, Entry>();
  for (const ep of records.values()) {
    if (
      !ep.sha ||
      !ep.declaration ||
      ep.title !== title ||
      ep.position > count ||
      edits.has(ep.position) ||
      !["pending_upload", "approved", "replaced", "rebuilt"].includes(ep.stage)
    )
      throw Error("第 " + ep.position + " 集的验收记录、集号或发布状态需要核对，已暂停重建");
    edits.set(ep.position, ep);
  }
  if (!edits.size) throw Error("无可用的改剧成片");
  return edits;
}

function verifyLiveEdits(drama: CatalogDrama, edits: Map<number, Entry>) {
  for (const [n, ep] of edits) {
    const id = ep.stage === "replaced" ? ep.newId : ep.feedId;
    if (!drama.sources.some((f) => f.feedId === id && f.position === n))
      throw Error("原剧第 " + n + " 集与验收记录不匹配，禁止删除");
  }
}

// A failed title can contain both approved receipts and freshly accepted edits.
// Authorize the complete snapshot together, without publishing edits separately.
export async function queueApprovedRebuild(
  dir: string,
  topic: string,
  drama: CatalogDrama,
  batch: Upload["batch"],
) {
  const journal = join(dir, "history.jsonl");
  const current = await episodeRecords(journal);
  if (
    !current.size ||
    (await readRebuild(dir)) ||
    [...current.values()].every(ep => ep.stage === "pending_upload" && ep.allowRebuild)
  )
    throw Error("旧任务已交接或进入重建，请刷新核对");
  checkFailedDrama(drama, topic);
  for (const ep of current.values()) {
    if (ep.versionConflict) throw Error(`第 ${ep.position} 集成片已变化，请复看并验收新版`);
    if (ep.recoveryState === "editing") {
      for (const issue of ep.recoveryIssues ?? []) {
        const edit = [...current.values()].find(row => row.position === issue.position);
        if (issue.topic !== topic || !edit || edit.newId === issue.feedId)
          throw Error(`第 ${issue.position} 集仍有未处理的拒审回执，未转入重建`);
      }
    }
    if (ep.stage === "approved" && ep.newId && ep.declaration) continue;
    if (!["ready", "pending_upload"].includes(ep.stage) || ep.newId ||
        !matchesOriginalEpisode(ep) || !ep.sha || !ep.editPlan?.trim() || ep.editPlanSha !== ep.sha ||
        (ep.stage === "pending_upload" && !ep.declaration))
      throw Error(`第 ${ep.position} 集的验收、修改方案或审核状态需要核对，未转入重建`);
  }
  const next = new Map(
    [...current].map(([id, ep]) => [
      id,
      {
        ...ep,
        stage: "pending_upload" as const,
        declaration: ep.declaration ?? 1,
        recoveryState: undefined,
        recoveryNote: undefined,
        recoveryIssues: undefined,
        auditStatus: 2,
        allowRebuild: true,
        hold: undefined,
        note: undefined,
      },
    ]),
  );
  const rows = verifyBatch(drama, next, batch);
  verifyLiveEdits(drama, editedRows(next, drama.topic_title, drama.count));
  for (const row of rows)
    await acceptedVideo(join(dir, row.feedId), row.title, row.position, row.sha!);
  const latest = await episodeRecords(journal);
  if (JSON.stringify([...latest]) !== JSON.stringify([...current]) || (await readRebuild(dir)))
    throw Error("任务已变化，请刷新核对");
  await appendEntries(journal, rows);
  return { mode: "rebuild", auditStatus: 2, handedOff: true, episodes: rows.length };
}

export async function rebuildFailedDrama(options: RebuildOptions) {
  const { dir, uid, topic, page, journal, batch, original, resources, retain } = options;
  const records = await episodeRecords(journal);
  const pending = checkBatch(records, batch);
  const previous = await readRebuild(dir);
  const resume = startedDeletion(previous);
  const title = pending[0]!.title;
  const count = resume ? previous!.count : original?.catalog.count;
  if (!count) throw Error("缺少原剧计划集数，禁止删除");
  const edits = editedRows(records, title, count);
  const batchKey = createHash("sha256")
    .update(
      JSON.stringify([
        uid,
        topic,
        title,
        count,
        [...edits.values()]
          .sort((a, b) => a.position - b.position)
          .map((ep) => [ep.position, ep.feedId, ep.sha, ep.declaration]),
      ]),
    )
    .digest("hex");
  if (
    resume &&
    (previous!.uid !== uid ||
      previous!.topic !== topic ||
      previous!.title !== title ||
      previous!.batchKey !== batchKey)
  )
    throw Error("原剧已进入重建，账号或验收版本变化，禁止重删、重传");
  let current: RebuildState = resume
    ? previous!
    : {
        uid,
        topic,
        title,
        count,
        batchKey,
        phase: "downloading",
        publishedIds: [],
        updatedAt: Date.now(),
      };
  const save = async (change: Partial<RebuildState>) => {
    current = await saveRebuild(dir, { ...current, ...change });
  };
  const checkCurrent = async () => {
    resources.signal?.throwIfAborted();
    await options.verifyAccount();
    checkBatch(await episodeRecords(journal), batch);
  };
  if (!resume) {
    if (!original) throw Error("原剧状态未核实");
    checkFailedDrama(original, topic);
    verifyBatch(original, records, batch);
    verifyLiveEdits(original, edits);
    const matches = await exactTopics(page, uid, title);
    if (matches.size !== 1 || !matches.has(topic))
      throw Error("原剧同名或不存在，请核对剧 ID，已停止重建");
    await save({ phase: "downloading" });
  }
  const stage = resume
    ? await restoreStagedDrama(dir, current, edits)
    : await stageFullDrama(
        resources,
        dir,
        title,
        count,
        edits,
        () => save({ phase: "checking" }),
        original?.topic_cover,
      );
  const manage = origin + "/home/creator/shortplayManage?uid=" + uid;
  if (!resume) {
    await save({ phase: "prepared", folder: stage.folder, manifest: stage.manifest });
    const live = await options.readLive();
    checkFailedDrama(live, topic);
    verifyBatch(live, await episodeRecords(journal), batch);
    verifyLiveEdits(live, edits);
    if (
      live.catalog.count !== count ||
      live.catalog.modified !== original!.catalog.modified ||
      live.short_play_audit_status !== original!.short_play_audit_status ||
      live.topic_cover !== original!.topic_cover
    )
      throw Error("下载期间原剧发生变化，已停止删除");
    // Check account-level publish restrictions before removing the failed original.
    retain(page);
    await page.goto(origin + "/home/creator/publish?uid=" + uid, { waitUntil: "load" });
    await assertPinduoduoPublishAllowed(page);
    retain();
    await page.goto(manage, { waitUntil: "load" });
    await checkCurrent();
    const last = await exactTopics(page, uid, title);
    const latest = last.get(topic);
    if (
      last.size !== 1 ||
      !latest ||
      !confirmsFailure(latest, live.short_play_audit_status) ||
      !latest.canDelete ||
      latest.count !== count ||
      latest.modified !== live.catalog.modified
    )
      throw Error("删除前原剧审核状态、权限或身份变化，原剧已保留");
    retain(page);
    await save({ phase: "deleting" });
    const refused = await deleteFailedTopic(page, uid, topic);
    if (refused) {
      const stillPresent = (await exactTopics(page, uid, title)).get(topic);
      if (stillPresent?.status === 2) await save({ phase: "prepared" });
      throw Error("删除未通过，请核对平台提示。" + refused);
    }
    await verifyCatalogAfterDelete(page, current);
    await save({ phase: "deleted" });
    retain();
  } else {
    await page.goto(manage, { waitUntil: "load" });
    await checkCurrent();
    // A crash after the delete intent must never result in a second delete.
    if (current.phase === "deleting") {
      await verifyCatalogAfterDelete(page, current);
      await save({ phase: "deleted" });
    }
  }
  await publishRebuiltDrama({
    ...options,
    signal: resources.signal,
    stage,
    checkCurrent,
    state: () => current,
    save,
  });
  if (!current.newTopic || current.pendingCount || current.publishedIds.length !== count)
    throw Error("未取得全部新剧回执，已暂停");
  await save({ phase: "done" });
  const latest = await episodeRecords(journal);
  checkBatch(latest, batch);
  const done = [...latest.values()].map((row) => ({
    ...row,
    stage: "rebuilt" as const,
    auditStatus: 2,
    newId: current.publishedIds[row.position - 1]!,
    newTopic: current.newTopic,
    note: undefined,
  }));
  await appendEntries(journal, done);
  return { stage: "rebuilt", newTopic: current.newTopic, count, results: done };
}
