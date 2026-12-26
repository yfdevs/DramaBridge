import { rejectedCoverTitle, titleRejectionNote } from "./cover-rejection.js";
import { isBindingPending } from "../shared/binding-pending.js";
import { fileSnapshotReader } from "../shared/file-snapshot.js";
import { setImmediate as yieldToIO } from "node:timers/promises";
import { isPinduoduoLoginRequired } from "../shared/login-required.js";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { appendFile, lstat, mkdtemp, readdir, rename } from "node:fs/promises";
import { z } from "zod";
import { acceptedVideo, digest, episodeFileName } from "./episode-media.js";
import { editPlanText, readEditEvidence } from "./edit-plan.js";
import { readRebuild, rebuildProgress, startedDeletion, type RebuildState } from "./rebuild-log.js";

import { boundEpisodeNumber, episodeNumber } from "./episode-number.js";

export function auditInfo(auditStatus?: number) {
  const mode =
    auditStatus === 2
      ? "rebuild"
      : auditStatus === 0 || auditStatus === 1 || auditStatus === 3
        ? "supplement"
        : "unknown";
  return { auditStatus, mode } as const;
}

export const id = z.string().regex(/^[1-9]\d{0,24}$/);
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const position = z.number().int().min(1).max(100000);
export const task = { topic: id, uid: id };
export const episode = { ...task, position, feedId: id };
const entry = z.object({
  feedId: id,
  position,
  order: z.array(id),
  title: z.string(),
  auditStatus: z.number().int().optional(),
  dramaAuditStatus: z.number().int().optional(),
  dramaAuditTopic: id.optional(),
  dramaAuditCheckedAt: z.number().optional(),
  dramaAuditNote: z.string().optional(),
  dramaAuditReason: z.string().optional(),
  automationCheckedAt: z.number().optional(),
  recoveryCheckedAt: z.number().optional(),
  recoveryAttempts: z.number().int().nonnegative().optional(),
  recoveryState: z.enum(["waiting", "resumed", "editing", "confirmed"]).optional(),
  recoveryNote: z.string().optional(),
  recoveryIssues: z.array(z.object({ feedId: id, position, reason: z.string(), topic: id })).optional(),
  replacementTargetOrder: z.array(id).optional(),
  coverIssue: z.string().optional(),
  coverCheckedAt: z.number().optional(),
  coverNote: z.string().optional(),
  coverRepair: z.object({
    topic: id,
    stage: z.enum(["generated", "saving", "saved", "title_rejected"]),
    rejection: z.string().optional(),
    originalCover: z.string(),
    file: z.string(), sha: hash,
    targetCover: z.string().optional(),
    saveAcceptedAt: z.number().optional(),
    verification: z.enum(["pending-review", "waiting", "conflict"]).optional(),
    observedCover: z.string().nullish(),
    order: z.array(id),
    updatedAt: z.number(),
  }).optional(),
  numberCheckAt: z.number().optional(),
  numberCheckNote: z.string().optional(),
  numberCheckPending: z.boolean().optional(),
  cleanedAt: z.number().optional(),
  cleanedBytes: z.number().optional(),
  allowRebuild: z.boolean().optional(),
  newTopic: id.optional(),
  desc: z.string().optional(),
  hold: z.string().optional(),
  count: z.number().int().nonnegative().optional(),
  unbound: z.boolean().optional(),
  insertedAt: z.number().int().nonnegative().optional(),
  batchId: z.string().optional(),
  stage: z.enum([
    "queued",
    "downloaded",
    "ready",
    "pending_upload",
    "upload_failed",
    "sending",
    "accepted",
    "review",
    "approved",
    "rejected",
    "replacing",
    "replaced",
    "rebuilt",
  ]),
  declaration: z.number().int().min(1).max(4).optional(),
  sha: hash.optional(),
  newId: id.optional(),
  matchedReceipt: id.optional(),
  priorReceipt: z
    .object({
      position,
      sha: hash,
      newId: id,
      time: z.number(),
      stage: z.enum(["approved", "rejected"]),
    })
    .optional(),
  time: z.number(),
  createdAt: z.number().optional(),
  note: z.string().optional(),
  updatedAt: z.number().optional(),
  accountName: z.string().optional(),
  reason: z.string().optional(),
  editPlan: z.string().optional(),
  editPlanSha: hash.optional(),
  previewPlan: z.object({ sha: hash, text: editPlanText }).optional(),
});
// Derived from the editable file, never persisted as an upload receipt.
export type Entry = z.infer<typeof entry> & { versionConflict?: string };

export const batchMember = z.strictObject({
  feedId: id,
  position,
  sha: hash,
  declaration: z.number().int().min(1).max(4),
});
const handoffSchema = z.object({
  allowRebuild: z.boolean().optional(),
  accountKey: hash,
  ...episode,
  sha: hash,
  declaration: z.number().int().min(1).max(4),
});

// Older versions appended a generic waiting note after an explicit refusal.
// Recover it only across consecutive records for the same unaccepted save.
function restoreCoverRejection(item: Entry, previous?: Entry) {
  const state = item.coverRepair;
  if (!state) return;
  if (state.stage === "saving" && state.targetCover && state.saveAcceptedAt === undefined) {
    const prior = previous?.coverRepair;
    const sameAttempt = item.coverNote !== "已发出封面保存请求，正在核对平台结果。" &&
      prior?.stage === "title_rejected" && previous?.title === item.title &&
      prior.topic === state.topic && prior.sha === state.sha && prior.targetCover === state.targetCover &&
      prior.originalCover === state.originalCover && JSON.stringify(prior.order) === JSON.stringify(state.order);
    const rejection = rejectedCoverTitle(item.coverNote) ?? (sameAttempt ? prior.rejection : undefined);
    if (rejection) {
      state.stage = "title_rejected";
      state.rejection = rejection;
      delete state.verification;
    }
  }
  if (state.stage === "title_rejected" && state.rejection) item.coverNote = titleRejectionNote(state.rejection);
}

const readEpisodeSnapshot = fileSnapshotReader(async (history) => {
  const records = new Map<string, Entry>();
  const rejected = new Map<string, Entry>();
  const acceptedAt = new Map<string, number>();
  const creationErrors = new Map<string, Entry>();
  let parsed = 0;
  for (const line of history.split("\n")) {
    if (!line) continue;
    if (++parsed % 256 === 0) await yieldToIO();
    const item = entry.parse(JSON.parse(line));
    restoreCoverRejection(item, records.get(item.feedId));
    if (item.stage === "ready" && item.sha) acceptedAt.set(item.feedId + "/" + item.sha, item.time);
    if (item.stage === "rejected" && item.newId) rejected.set(item.newId, item);
    if (item.stage === "upload_failed" && item.batchId &&
        item.note?.startsWith("PINDUODUO_DRAMA_CREATE_HTTP_ERROR: HTTP 400，")) {
      const key = item.feedId + "/" + item.batchId;
      if (!creationErrors.has(key)) creationErrors.set(key, item);
    }
    if (item.sha && item.editPlanSha && item.editPlanSha !== item.sha) {
      delete item.editPlan;
      delete item.editPlanSha;
    }
    // Older journals reset `time` during editing and publishing. Keep the first record's time.
    const createdAt = records.get(item.feedId)?.createdAt ?? item.createdAt ?? item.time;
    records.set(item.feedId, { ...item, createdAt });
  }
  return { records, rejected, creationErrors, acceptedAt };
});

export async function hasCreation400(journal: string, rows: Entry[], startedAt: number) {
  const { creationErrors } = await readEpisodeSnapshot(journal);
  return rows.length > 0 && rows.every(row => {
    const receipt = [...creationErrors.values()].find(e => e.feedId === row.feedId && (e.updatedAt ?? 0) >= startedAt);
    return receipt?.updatedAt && receipt.updatedAt >= startedAt && receipt.updatedAt - startedAt < 300_000 &&
      receipt.sha === row.sha && receipt.position === row.position && receipt.title === row.title;
  });
}

const editDigests = new Map<string, { stamp: string; sha: string }>();
async function changedEdit(folder: string, row: Entry, since: number) {
  const file = join(folder, "成片", episodeFileName(row.title, row.position));
  try {
    const info = await lstat(file, { bigint: true });
    if (Number(info.mtimeMs) <= since && Number(info.birthtimeMs) <= since) return;
    const stamp = [info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
    const cached = editDigests.get(file);
    const sha = cached?.stamp === stamp ? cached.sha : await digest(file);
    if (editDigests.size >= 256) editDigests.clear();
    editDigests.set(file, { stamp, sha });
    if (sha !== row.sha) return sha;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "unreadable";
  }
}

export async function episodeRecords(journal: string, successors?: Map<string, string>) {
  const { records, rejected, acceptedAt } = await readEpisodeSnapshot(journal);
  // An unbound rejection can itself become the source of the next edit.
  // Resolve the exact receipt chain in the working copy only. Keep the journal intact.
  const superseded = new Set<string>();
  for (const old of records.values()) {
    if (old.stage !== "rejected" || !old.unbound || !old.newId || !old.sha) continue;
    const next = records.get(old.newId);
    if (!next?.unbound || next.position !== old.position || next.title !== old.title ||
        !next.sha || next.sha === old.sha || next.editPlanSha !== next.sha || !next.editPlan?.trim() ||
        next.time <= old.time || !matchesOriginalEpisode(next) || !matchesOriginalEpisode(old) ||
        [...records.values()].some(row => row !== old && row.newId === old.newId)) continue;
    superseded.add(old.feedId);
    if (old.count === next.count && old.editPlanSha === old.sha && old.editPlan?.trim())
      successors?.set(old.feedId, next.feedId);
  }
  for (const id of superseded) records.delete(id);
  for (const row of records.values()) {
    if (!row.sha || !["ready", "pending_upload", "accepted", "review", "approved", "rejected"].includes(row.stage)) continue;
    const since = acceptedAt.get(row.feedId + "/" + row.sha) ?? row.time;
    const changed = await changedEdit(join(dirname(journal), row.feedId), row, since);
    if (changed) row.versionConflict = changed;
  }
  // Recovery writes its hold to every episode. Only release it when every
  // rejected receipt is linked to a different accepted edit in this topic.
  for (const row of records.values()) {
    if (row.recoveryState !== "editing" || !row.recoveryIssues?.length) continue;
    if (!row.recoveryIssues.every(issue => {
      const old = rejected.get(issue.feedId);
      if (!old?.sha || old.position !== issue.position || old.title !== row.title ||
          basename(dirname(journal)) !== issue.topic) return false;
      const edit = records.get(old.feedId) ?? records.get(issue.feedId);
      return edit && edit.position === issue.position && edit.title === old.title && edit.time > old.time &&
        edit.sha && edit.sha !== old.sha && edit.editPlanSha === edit.sha && edit.editPlan?.trim() &&
        ["ready", "pending_upload", "accepted", "review", "approved", "replaced"].includes(edit.stage);
    })) continue;
    row.recoveryState = "resumed";
    row.recoveryNote = "拒审集已重新验收，等待核对剧目审核状态";
    row.recoveryIssues = undefined;
  }
  return records;
}

function displayEntry(row: Entry, evidence: Map<string, string>) {
  const { previewPlan: _preview, ...entry } = row;
  const editEvidence =
    !entry.editPlan && entry.sha ? evidence.get(entry.feedId + "/" + entry.sha) : undefined;
  return { ...entry, ...(editEvidence ? { editEvidence } : {}),
    ...(row.versionConflict ? { note: "成片已变化或无法读取，已暂停旧版上传和替换，请复看并验收新版" } : {}) };
}

export async function episodeStatus(dir: string, row?: Entry) {
  if (!row) return { stage: "todo" };
  const state = await readRebuild(dir);
  return {
    ...displayEntry(row, await readEditEvidence(dir)),
    ...auditInfo(state ? 2 : row.auditStatus),
    ...(state ? { rebuild: rebuildProgress(state) } : {}),
  };
}

export async function appendEntries(journal: string, items: Entry[]) {
  if (!items.length) return;
  const updatedAt = Date.now();
  const lines = items.map((item) => JSON.stringify(entry.parse({ ...item, updatedAt }))).join("\n");
  await appendFile(journal, lines + "\n", { flush: true });
}

export function appendEntry(journal: string, item: Entry) {
  return appendEntries(journal, [item]);
}

export function needsEdit(row: Pick<Entry, "stage">) {
  return ["queued", "downloaded", "ready"].includes(row.stage);
}

function alreadyPublished(ep: Pick<Entry, "stage" | "newId">) {
  return !!ep.newId && ["accepted", "review", "approved", "replaced", "rebuilt"].includes(ep.stage);
}

export function batchProgress(entries: Iterable<Entry>) {
  const all = [...entries];
  const pending = all.filter((ep) => !alreadyPublished(ep));
  const changed = all.filter(ep => ep.versionConflict);
  const hold = changed.length ? "第 " + changed.map(ep => ep.position).join("、") + " 集成片变化，请验收新版，已暂停旧版上传和替换" : pending.find((ep) => ep.hold)?.hold;
  const waiting = pending.filter(
    (ep) => ep.versionConflict || ep.stage !== "pending_upload" || !ep.sha || !ep.declaration,
  );
  return {
    total: pending.length,
    handedOff: pending.length - waiting.length,
    waiting: waiting.map((ep) => ep.position).sort((a, b) => a - b),
    ready: pending.length > 0 && !waiting.length && !hold,
    ...(hold ? { hold } : {}),
  };
}

export async function recordEditPlan(root: string, raw: unknown) {
  const { accountKey, uid, topic, feedId, position, sha, editPlan } = z
    .object({ accountKey: hash, ...episode, sha: hash, editPlan: editPlanText })
    .parse(raw);
  const dir = join(root, accountKey, uid, topic);
  const journal = join(dir, "history.jsonl");
  const current = (await episodeRecords(journal)).get(feedId);
  if (!current || current.position !== position || current.sha !== sha)
    throw Error("记录与成片版本不一致，请刷新后再填写方案");
  await acceptedVideo(join(dir, feedId), current.title, position, sha);
  const latest = (await episodeRecords(journal)).get(feedId);
  if (
    !latest ||
    latest.updatedAt !== current.updatedAt ||
    latest.sha !== sha ||
    latest.stage !== current.stage
  )
    throw Error("处理状态已变化，请刷新后再保存方案");
  await appendEntry(journal, { ...latest, editPlan, editPlanSha: sha });
  return { position, feedId, sha, editPlan, stage: current.stage };
}

// One durable handoff authorizes only this version. The worker checks the entire drama.
export function matchesOriginalEpisode(row: Entry) {
  if (row.desc && (row.unbound ? episodeNumber : boundEpisodeNumber)(row.title, row.desc) !== row.position)
    return false;
  return row.unbound ? !!row.desc && !row.order.includes(row.feedId) : row.order.includes(row.feedId);
}

export function rejectedCreationTitle(rows: Iterable<Pick<Entry, "stage" | "note">>) {
  return [...rows].some(ep => ep.stage === "upload_failed" &&
    /PINDUODUO_DRAMA_CREATE_REJECTED:.*短剧名称不符合要求/.test(ep.note ?? ""));
}

export async function handoffEpisode(root: string, raw: unknown, retry = false) {
  const { accountKey, uid, topic, feedId, position, sha, declaration, allowRebuild } =
    handoffSchema.parse(raw);
  const dir = join(root, accountKey, uid, topic);
  const journal = join(dir, "history.jsonl");
  const records = await episodeRecords(journal);
  const titleBlock = [...records.values()].find(ep => ep.coverRepair?.stage === "title_rejected");
  if (titleBlock) throw Error(titleBlock.coverNote ?? "剧名需修改，已暂停交接");
  const rebuild = await readRebuild(dir);
  if (retry && rebuild?.phase === "creating" && !rebuild.newTopic)
    throw Error("请先核对建剧结果，禁止直接重试上传");
  if (retry && rejectedCreationTitle(records.values()))
    throw Error("平台拒绝原剧名，保留任务，禁止原名重试");
  const row = records.get(feedId);
  if (
    !row ||
    row.position !== position ||
    row.sha !== sha ||
    !matchesOriginalEpisode(row)
  )
    throw Error("验收版本或原集不匹配，请核对成片");
  if (row.auditStatus === 2 || startedDeletion(rebuild)) {
    if (allowRebuild === false) throw Error("仅授权普通补传，审核失败剧不能交接");
    if (allowRebuild !== true && (row.stage === "ready" || retry || row.allowRebuild !== true))
      throw Error("审核失败剧需确认删除原剧并重建。取得授权后请传 allowRebuild=true");
  }
  if (row.versionConflict) throw Error("成片已变化，请重新验收后交接");
  const response = (stage: Entry["stage"]) => ({
    handedOff: true,
    ...auditInfo(row.auditStatus),
    stage,
    feedId,
    position,
    sha,
    batch: batchProgress(records.values()),
  });
  if (
    row.declaration !== undefined &&
    row.stage !== "ready" &&
    !(retry && row.stage === "upload_failed")
  ) {
    if (row.declaration !== declaration) throw Error("已交接的成片声明不一致");
    return response(row.stage);
  }
  if (row.stage === "ready" && startedDeletion(rebuild))
    throw Error("已进入整剧重建，禁止更换验收版本");
  if (row.stage !== "ready" && !(retry && row.stage === "upload_failed"))
    throw Error("请先完成成片验收");
  if (row.stage === "ready" && (!row.editPlan?.trim() || row.editPlanSha !== row.sha))
    throw Error("本版成片尚未记录修改方案，请先填写方案再交接");
  const retryGroup =
    retry && row.stage === "upload_failed" && row.batchId
      ? [...records.values()].filter(
          (ep) => ep.stage === "upload_failed" && ep.batchId === row.batchId,
        )
      : [row];
  let video: string | undefined;
  const pending: Entry[] = [];
  for (const ep of retryGroup) {
    const value = ep === row ? declaration : ep.declaration;
    if (!ep.sha || !value) throw Error("本批有成片缺少验收或内容声明，请核对");
    const file = await acceptedVideo(join(dir, ep.feedId), ep.title, ep.position, ep.sha);
    if (ep === row) video = file;
    const item = {
      ...ep,
      stage: "pending_upload" as const,
      declaration: value,
      allowRebuild: allowRebuild ?? ep.allowRebuild ?? false,
      note: undefined,
      batchId: undefined,
      recoveryState: undefined,
      recoveryNote: undefined,
      recoveryIssues: undefined,
      recoveryAttempts: retry ? ep.recoveryAttempts ?? 0 : 0,
      recoveryCheckedAt: retry ? ep.recoveryCheckedAt : undefined,
    };
    pending.push(item);
    records.set(ep.feedId, item);
  }
  await appendEntries(journal, pending);
  return { ...response("pending_upload"), video };
}

export function queuedBatch(rows: Iterable<Entry>) {
  const entries = [...rows];
  if (!batchProgress(entries).ready) return [];
  return entries
    .filter((ep) => ep.stage === "pending_upload")
    .sort((a, b) => a.position - b.position)
    .map(({ feedId, position, sha, declaration }) =>
      batchMember.parse({ feedId, position, sha, declaration }),
    );
}

export function checkBatch(records: Map<string, Entry>, requested: z.infer<typeof batchMember>[]) {
  const actual = queuedBatch(records.values());
  if (
    !actual.length ||
    actual.length !== requested.length ||
    new Set(actual.map((ep) => ep.position)).size !== actual.length ||
    actual.some((ep, index) => {
      const other = requested[index]!;
      return (
        ep.feedId !== other.feedId ||
        ep.position !== other.position ||
        ep.sha !== other.sha ||
        ep.declaration !== other.declaration
      );
    })
  )
    throw Error("整剧尚未全部交接、版本已变化或已经提交，禁止重复补传");
  return actual.map((ep) => records.get(ep.feedId)!);
}

export async function processRepairQueue(
  root: string,
  run: (command: Record<string, unknown> & { action: string }) => Promise<unknown>,
  stopped: () => boolean,
  canRun: (accountKey: string) => boolean = () => true,
  onScan?: (rows: Awaited<ReturnType<typeof listEpisodeHistory>>) => void,
) {
  const blocked = new Set<string>();
  const available = (key: string) => !blocked.has(key) && canRun(key);
  const execute = run;
  run = async command => {
    const key = String(command.accountKey);
    try { return await execute(command); }
    catch (error) { if (isPinduoduoLoginRequired(error)) blocked.add(key); throw error; }
  };
  // A topic-level cover rejection can make every card look rejected while
  // individual work receipts remain approved. Inspect the native banner too.
  const eligible = (row: Awaited<ReturnType<typeof listEpisodeHistory>>[number]) => row.coverRepair?.stage !== "title_rejected";
  const activeHistory = async () => (await listEpisodeHistory(root)).filter(eligible);
  const initial = await listEpisodeHistory(root);
  onScan?.(initial);
  for (const drama of initial.filter(eligible)) {
    if (!available(drama.accountKey)) continue;
    if (stopped()) return;
    if ((drama.rebuild && !["downloading", "checking", "prepared", "done"].includes(drama.rebuild.phase)) ||
        !/封面|海报|最近一次短剧内容更新审核失败/.test(drama.dramaAuditReason ?? "") ||
        Date.now() - (drama.coverCheckedAt ?? 0) < (drama.coverNote?.startsWith("封面检查未完成") ? 5 : 60) * 60_000) continue;
    const journal = join(root, drama.accountKey, drama.uid, drama.topic, "history.jsonl");
    await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({ ...ep, coverCheckedAt: Date.now() })));
    try {
      await run({ accountKey: drama.accountKey, uid: drama.uid, topic: drama.topic, action: "inspect_cover" });
    } catch (error) {
      if (isPinduoduoLoginRequired(error)) continue;
      await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({ ...ep,
        coverNote: "封面检查未完成：" + (error instanceof Error ? error.message : String(error)).slice(0, 1000),
      })));
    }
    break;
  }
  for (const drama of await activeHistory()) {
    if (!available(drama.accountKey)) continue;
    if (stopped()) return;
    const pendingSave = drama.coverRepair?.stage === "saving";
    if ((!drama.coverIssue && !pendingSave) || drama.coverRepair?.stage === "saved" ||
        (drama.rebuild && !["downloading", "checking", "prepared", "done"].includes(drama.rebuild.phase)) ||
        (drama.coverNote && Date.now() - (drama.coverCheckedAt ?? 0) < (pendingSave ? 60_000 : 10 * 60_000))) continue;
    const journal = join(root, drama.accountKey, drama.uid, drama.topic, "history.jsonl");
    await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({ ...ep, coverCheckedAt: Date.now() })));
    try {
      await run({ accountKey: drama.accountKey, uid: drama.uid, topic: drama.topic, action: "repair_cover" });
    } catch (error) {
      if (isPinduoduoLoginRequired(error)) continue;
      await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({ ...ep,
        coverNote: "封面修复未完成：" + (error instanceof Error ? error.message : String(error)).slice(0, 1000),
      })));
    }
    break;
  }
  // Reconcile durable intents before considering another submission. Backoff is
  // persisted so restarting the app cannot turn an uncertain result into a loop.
  const recoveryRows = await activeHistory();
  for (const drama of recoveryRows) {
    if (!available(drama.accountKey)) continue;
    if (stopped()) return;
    if (drama.coverRepair?.stage === "saving" || (drama.coverIssue && drama.coverRepair?.stage !== "saved") ||
        (/封面|海报|最近一次短剧内容更新审核失败/.test(drama.dramaAuditReason ?? "") && !drama.coverCheckedAt) ||
        drama.coverNote?.startsWith("封面检查未完成")) continue;
    if (drama.episodes.some(ep => ep.versionConflict)) continue;
    if (drama.recoveryState === "editing") {
      const child = recoveryRows.find(d => d.uid === drama.uid && d.accountKey === drama.accountKey &&
        d.topic === drama.rebuild?.newTopic && d.title === drama.title);
      if (drama.rebuild?.phase !== "publishing" || !child || !child.episodes.length ||
          !child.episodes.every(e => ["approved", "replaced"].includes(e.stage) && e.newId && !e.versionConflict) ||
          !drama.recoveryIssues?.length || !drama.recoveryIssues.every(issue => issue.topic === child.topic &&
            child.episodes.some(e => e.position === issue.position))) continue;
    }
    if (rejectedCreationTitle(drama.episodes)) continue;
    const pendingBinding = drama.rebuild?.phase === "publishing" && !!drama.rebuild.awaitingBinding;
    const affected = drama.episodes.filter(ep => pendingBinding || ["upload_failed", "replacing"].includes(ep.stage) ||
      (ep.stage === "rejected" && ep.recoveryState !== "editing") ||
      (ep.stage === "approved" && (ep.note?.includes("无法确认缺集位置") ||
        (ep.unbound &&
          drama.episodes.every(row => ["approved", "replaced"].includes(row.stage))))));
    if (!affected.length) continue;
    const attempts = Math.max(...affected.map(ep => ep.recoveryAttempts ?? 0));
    const checked = Math.max(...affected.map(ep => ep.recoveryCheckedAt ?? ep.updatedAt ?? ep.time));
    const interval = pendingBinding ? 60_000 : drama.rebuild?.checkingCreation ? 120_000 :
      Math.min(60 * 60_000, 120_000 * 2 ** Math.min(attempts, 5));
    if (Date.now() - checked < interval) continue;
    const journal = join(root, drama.accountKey, drama.uid, drama.topic, "history.jsonl");
    // Stamp before entering the browser, including failures and process exits.
    await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({
      ...ep, recoveryCheckedAt: Date.now(), recoveryAttempts: attempts + 1,
    })));
    try {
      await run({ accountKey: drama.accountKey, uid: drama.uid, topic: drama.topic, action: "recover_task" });
    } catch (error) {
      if (isPinduoduoLoginRequired(error)) continue;
      const note = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
      await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({
        ...ep, recoveryState: "waiting", recoveryNote: "自动核对未完成：" + note,
      })));
    }
  }
  // Resolve existing held tasks serially. This step only downloads and records
  // identity evidence; newly found problem episodes still require edit acceptance.
  for (const drama of await activeHistory()) {
    if (!available(drama.accountKey)) continue;
    if (stopped()) return;
    if (!drama.batch.hold?.includes("作品名称缺少明确集号") ||
        (drama.rebuild && !["downloading", "checking", "prepared"].includes(drama.rebuild.phase)) ||
        (!drama.numberCheckPending && Date.now() - Math.max(...drama.episodes.map(ep => ep.numberCheckAt ?? 0)) < 60 * 60_000)) continue;
    const target = { accountKey: drama.accountKey, uid: drama.uid, topic: drama.topic };
    let note: string;
    try {
      const result = z.object({ matched: z.number().int().nonnegative(), total: z.number().int().nonnegative(), results: z.array(z.object({ feedId: id, reason: z.string().optional() })) }).parse(
        await run({ ...target, action: "discover_numbers" }),
      );
      if (stopped()) return;
      let added: number[] = [];
      if (result.matched || !result.total) {
        const created = z.object({ added: z.array(position) }).parse(await run({ ...target, action: "create" }));
        added = created.added;
        if (stopped()) return;
        if (added.length) await run({ ...target, action: "download", positions: added });
      }
      note = `自动识别 ${result.matched} / ${result.total} 条，新增 ${added.length} 集待修改验收。` +
        result.results.filter(row => row.reason).slice(0, 3).map(row => `${row.feedId}：${row.reason}`).join("；");
    } catch (error) {
      if (isPinduoduoLoginRequired(error)) continue;
      note = "自动识别未完成：" + (error instanceof Error ? error.message : String(error));
    }
    const journal = join(root, drama.accountKey, drama.uid, drama.topic, "history.jsonl");
    const current = await episodeRecords(journal);
    await appendEntries(journal, [...current.values()].map(ep => ({ ...ep, numberCheckAt: Date.now(), numberCheckPending: false, numberCheckNote: note.slice(0, 1000) })));
    // Let regular uploads/reviews proceed before downloading the next held drama.
    break;
  }
  // Acceptance already fixes the file and edit plan; hand it off without a second click.
  for (const drama of await activeHistory()) {
    if (!available(drama.accountKey)) continue;
    if (stopped()) return;
    if (drama.batch.hold) continue;
    for (const ep of drama.episodes) {
      if (stopped()) return;
      if (ep.stage !== "ready" || !ep.sha || !ep.editPlan || ep.editPlanSha !== ep.sha) continue;
      // Removing a failed original still requires the version's rebuild authorization.
      if (ep.auditStatus === 2 && ep.allowRebuild !== true) continue;
      try {
        await handoffEpisode(root, {
          accountKey: drama.accountKey,
          uid: drama.uid,
          topic: drama.topic,
          feedId: ep.feedId,
          position: ep.position,
          sha: ep.sha,
          declaration: ep.declaration ?? 1,
          allowRebuild: ep.allowRebuild ?? false,
        });
      } catch (error) {
      if (isPinduoduoLoginRequired(error)) continue;
        const journal = join(root, drama.accountKey, drama.uid, drama.topic, "history.jsonl");
        const latest = (await episodeRecords(journal)).get(ep.feedId);
        if (latest?.stage === "ready" && latest.sha === ep.sha)
          await appendEntry(journal, {
            ...latest,
            note: error instanceof Error ? error.message : String(error),
          });
      }
    }
  }
  const rows = await activeHistory();
  // A full rebuild can spend tens of minutes transcoding. Drain ready
  // supplements first, retaining creation order within each group.
  const uploads = [...rows].sort((a, b) =>
    Number(!!a.rebuild || a.auditStatus === 2) - Number(!!b.rebuild || b.auditStatus === 2));
  for (const { accountKey, uid, topic, batch: progress, coverIssue, coverRepair, coverNote, coverCheckedAt, dramaAuditReason, rebuild, recoveryState } of uploads) {
    if (!available(accountKey)) continue;
    if (stopped()) return;
    if (!progress.ready || recoveryState === "editing" || (rebuild?.phase === "publishing" && rebuild.awaitingBinding)) continue;
    if (coverRepair?.stage === "saving" || (coverIssue && coverRepair?.stage !== "saved")) continue;
    if ((/封面|海报|最近一次短剧内容更新审核失败/.test(dramaAuditReason ?? "") && !coverCheckedAt) || coverNote?.startsWith("封面检查未完成")) continue;
    const journal = join(root, accountKey, uid, topic, "history.jsonl");
    const records = await episodeRecords(journal);
    const batch = queuedBatch(records.values());
    if (!batch.length || stopped()) continue;
    if (!rebuild && batch.some(ep => {
      const row = records.get(ep.feedId)!;
      return row.auditStatus === 2 && !row.allowRebuild;
    })) continue;
    if (!rebuild && [...records.values()].some(ep => ep.stage === "approved")) {
      // A title may have failed while the rejected episodes were being recut.
      // Never turn a change of route into an upload failure or infer permission.
      if ([...records.values()].some(ep => ep.recoveryState === "waiting" &&
          Date.now() - (ep.recoveryCheckedAt ?? 0) < 120_000)) continue;
      let result;
      try {
        result = z.object({ topic: id, title: z.string(), auditStatus: z.number() })
          .parse(await run({ accountKey, uid, topic, action: "get" }));
        if (result.topic !== topic || result.title !== [...records.values()][0]!.title ||
            auditInfo(result.auditStatus).mode === "unknown") throw Error("剧目身份或审核状态无法确认");
      } catch (error) {
        if (isPinduoduoLoginRequired(error)) continue;
        await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({
          ...ep, recoveryState: "waiting", recoveryCheckedAt: Date.now(),
          recoveryNote: "剧目复查失败，稍后重试：" + String(error).slice(0, 200),
        })));
        continue;
      }
      if (stopped()) return;
      const latest = await episodeRecords(journal);
      if (JSON.stringify(queuedBatch(latest.values())) !== JSON.stringify(batch)) continue;
      const authorize = result.auditStatus === 2 && batch.some(ep => !latest.get(ep.feedId)?.allowRebuild);
      if (authorize || [...latest.values()].some(ep => ep.recoveryState))
        await appendEntries(journal, [...latest.values()].map(ep => ({
        ...ep, auditStatus: result.auditStatus, recoveryState: "resumed", recoveryIssues: undefined,
        recoveryNote: authorize ? "成片已验收，整剧审核失败，请点击整剧重建确认授权" : undefined,
      })));
      if (authorize) continue;
    }
    const submitted = await episodeRecords(journal);
    if (JSON.stringify(queuedBatch(submitted.values())) !== JSON.stringify(batch)) continue;
    try {
      await run({ accountKey, uid, topic, action: "upload", batch });
    } catch (error) {
      if (isPinduoduoLoginRequired(error)) continue;
      if (isBindingPending(error)) {
        await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({ ...ep,
          recoveryState: "waiting", recoveryCheckedAt: Date.now(), recoveryNote: error.message,
        })));
        continue;
      }
      // An uncertain submission stays in 'sending'. Never retry it automatically.
      const current = await episodeRecords(journal);
      const batchId = randomUUID();
      const note = (error instanceof Error ? error.message : String(error))
        .replace(/https?:\/\/[^\s]+/gi, "[链接]")
        .replace(/(提取码|密码)\s*[：:]?\s*\S+/g, "$1已隐藏")
        .slice(0, 1000);
      const failed: Entry[] = [];
      for (const { feedId, sha } of batch) {
        const row = current.get(feedId);
        if (
          row?.stage !== "pending_upload" ||
          row.sha !== sha ||
          row.updatedAt !== submitted.get(feedId)?.updatedAt
        )
          continue;
        const reason = error && typeof error === "object" && "dramaAuditReason" in error && typeof error.dramaAuditReason === "string" ? error.dramaAuditReason : row.dramaAuditReason;
        failed.push({ ...row, stage: "upload_failed", batchId, note, dramaAuditReason: reason });
      }
      await appendEntries(journal, failed);
    }
  }
  // Recover stalled requests using the read-only works list, never by replaying a publish.
  for (const { accountKey, uid, topic, episodes } of rows) {
    if (!available(accountKey)) continue;
    const sending = episodes.filter(
      (ep) =>
        ep.stage === "sending" &&
        Date.now() - (ep.updatedAt ?? ep.time) >= (ep.note ? 10 * 60_000 : 120_000),
    );
    for (const time of new Set(sending.map((ep) => ep.time))) {
      if (stopped()) return;
      if (!available(accountKey)) break;
      try {
        await run({ accountKey, uid, topic, action: "reconcile", time });
      } catch (error) {
      if (isPinduoduoLoginRequired(error)) continue;
        const journal = join(root, accountKey, uid, topic, "history.jsonl");
        const pending = [...(await episodeRecords(journal)).values()].filter(
          (ep) => ep.stage === "sending" && ep.time === time,
        );
        const note = error instanceof Error ? error.message : String(error);
        await appendEntries(
          journal,
          pending.map((ep) => ({ ...ep, note })),
        );
      }
    }
  }
  // Existing receipts can still be checked while another episode awaits editing.
  for (const { accountKey, uid, topic, episodes } of rows) {
    if (!available(accountKey)) continue;
    const journal = join(root, accountKey, uid, topic, "history.jsonl");
    for (const ep of episodes) {
      if (!available(accountKey)) break;
      if (stopped()) return;
      if (
        !ep.newId ||
        !["accepted", "review"].includes(ep.stage) ||
        Date.now() - (ep.updatedAt ?? ep.time) < 120000
      )
        continue;
      const { feedId, position, newId } = ep;
      const current = (await episodeRecords(journal)).get(feedId);
      if (
        !current ||
        current.stage !== ep.stage ||
        current.newId !== newId ||
        current.updatedAt !== ep.updatedAt ||
        stopped()
      )
        continue;
      try {
        await run({ accountKey, uid, topic, feedId, position, action: "review", newId });
      } catch (error) {
      if (isPinduoduoLoginRequired(error)) continue;
        const latest = (await episodeRecords(journal)).get(feedId);
        if (
          latest?.stage !== ep.stage ||
          latest.newId !== newId ||
          latest.updatedAt !== ep.updatedAt
        )
          continue;
        await appendEntry(journal, {
          ...latest,
          note: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  // Re-read after review so the last approval can immediately release the whole title.
  for (const drama of await activeHistory()) {
    if (!available(drama.accountKey)) continue;
    if (stopped()) return;
    const { accountKey, uid, topic } = drama;
    const journal = join(root, accountKey, uid, topic, "history.jsonl");
    const records = [...(await episodeRecords(journal)).values()];
    const pending = records.filter((ep) => ep.stage !== "replaced");
    if (
      drama.rebuild ||
      drama.coverRepair?.stage === "saving" || (drama.coverIssue && drama.coverRepair?.stage !== "saved") ||
      drama.recoveryState === "waiting" || drama.recoveryState === "editing" ||
      drama.batch.hold ||
      !pending.length ||
      pending.some(
        (ep) => ep.stage !== "approved" || !ep.newId || ep.hold || ep.auditStatus === 2,
      ) ||
      Date.now() - Math.max(...pending.map((ep) => ep.automationCheckedAt ?? 0)) < 120_000
    )
      continue;
    const members = pending.map(({ feedId, position, newId }) => ({
      feedId,
      position,
      newId: newId!,
    }));
    try {
      const review = z
        .object({
          protocol: z
            .object({ version: z.string(), ids: z.tuple([z.number(), z.number()]) })
            .optional(),
          order: z.array(id).optional(),
          note: z.string().optional(),
        })
        .parse(await run({ accountKey, uid, topic, action: "review_bindings", members }));
      if (review.note && !review.order) {
        const latest = [...(await episodeRecords(journal)).values()];
        await appendEntries(journal, latest.filter(ep => ep.stage === "approved")
          .map(ep => ({ ...ep, automationCheckedAt: Date.now(), note: review.note })));
        continue;
      }
      if (stopped()) return;
      if (review.protocol && review.order)
        await run({
          accountKey,
          uid,
          topic,
          action: "replace_batch",
          members,
          version: review.protocol.version,
          ids: review.protocol.ids,
          order: review.order,
          agreed: true,
        });
    } catch (error) {
      if (isPinduoduoLoginRequired(error)) continue;
      const latest = [...(await episodeRecords(journal)).values()];
      await appendEntries(
        journal,
        latest
          .filter((ep) => ep.stage === "approved")
          .map((ep) => ({
            ...ep,
            automationCheckedAt: Date.now(),
            note: error instanceof Error ? error.message : String(error),
          })),
      );
    }
  }
  for (const drama of await activeHistory()) {
    if (!available(drama.accountKey)) continue;
    if (stopped()) return;
    if (
      !drama.episodes.every((ep) => ["replaced", "rebuilt"].includes(ep.stage)) ||
      Date.now() - Math.max(...drama.episodes.map((ep) => ep.dramaAuditCheckedAt ?? 0)) < 10 * 60_000
    )
      continue;
    try {
      await run({
        accountKey: drama.accountKey,
        uid: drama.uid,
        topic: drama.topic,
        action: "review_drama",
      });
    } catch (error) {
      if (isPinduoduoLoginRequired(error)) continue;
      const journal = join(root, drama.accountKey, drama.uid, drama.topic, "history.jsonl");
      await appendEntries(
        journal,
        [...(await episodeRecords(journal)).values()].map((ep) => ({
          ...ep,
          dramaAuditCheckedAt: Date.now(),
          dramaAuditNote: error instanceof Error ? error.message : String(error),
        })),
      );
    }
  }
}

function removalState(records: Map<string, Entry>, rebuild: RebuildState | null | undefined) {
  const entries = [...records.values()];
  const revision = createHash("sha256")
    .update(JSON.stringify([entries, rebuild]))
    .digest("hex");
  let deleteBlocked: string | undefined;
  if (rebuild === null) deleteBlocked = "重建记录异常，请先核对平台进度";
  else if (
    startedDeletion(rebuild) &&
    (rebuild?.phase !== "done" || entries.some((ep) => ep.stage !== "rebuilt"))
  )
    deleteBlocked = "整剧重建尚未完成，需保留任务以便继续处理";
  else if (entries.some((ep) => ep.stage === "sending" || ep.stage === "replacing"))
    deleteBlocked = "发布或替换结果待核对，暂不能删除任务";
  else if (entries.some(ep => ep.coverRepair && ["generated", "saving"].includes(ep.coverRepair.stage)))
    deleteBlocked = "封面修复或保存结果尚未核对，暂不能删除任务";
  return { revision, deleteBlocked };
}

// The queue only consumes the active journals. Archive those in place, leaving
// every video, proof, and edit plan accessible at its original location.
export async function deleteRepairTask(root: string, raw: unknown) {
  const { accountKey, uid, topic, revision } = z
    .object({
      accountKey: hash,
      ...task,
      revision: hash,
      confirmed: z.literal(true),
    })
    .parse(raw);
  let dir = root;
  for (const part of [accountKey, uid, topic]) {
    dir = join(dir, part);
    if (!(await lstat(dir)).isDirectory()) throw Error("改剧任务目录异常，请刷新列表");
  }
  const journal = join(dir, "history.jsonl");
  const records = await episodeRecords(journal);
  const rebuild = await readRebuild(dir).catch(() => null);
  const state = removalState(records, rebuild);
  if (state.deleteBlocked) throw Error(state.deleteBlocked);
  if (!records.size || revision !== state.revision)
    throw Error("任务已更新或已删除，请刷新后重新确认");
  const archive = await mkdtemp(join(dir, "archived-"));
  const checkpoint = join(dir, "rebuild.jsonl");
  const archivedCheckpoint = join(archive, "rebuild.jsonl");
  if (rebuild) await rename(checkpoint, archivedCheckpoint);
  try {
    await rename(journal, join(archive, "history.jsonl"));
  } catch (error) {
    if (rebuild) await rename(archivedCheckpoint, checkpoint);
    throw error;
  }
  return { deleted: true, episodes: records.size };
}

export async function listEpisodeHistory(root: string) {
  async function folders(base: string, pattern: RegExp) {
    return (await readdir(base, { withFileTypes: true }))
      .filter((f) => f.isDirectory() && pattern.test(f.name))
      .map((f) => f.name);
  }
  const rows = [];
  for (const accountKey of await folders(root, /^[a-f0-9]{64}$/)) {
    for (const uid of await folders(join(root, accountKey), /^[1-9]\d*$/)) {
      for (const topic of await folders(join(root, accountKey, uid), /^[1-9]\d*$/)) {
        const dir = join(root, accountKey, uid, topic);
        const latest = await episodeRecords(join(dir, "history.jsonl"));
        const episodes = Array.from(latest.values()).sort((a, b) => a.position - b.position);
        if (!episodes.length) continue;
        const first = episodes[0]!;
        const cover = episodes.find(ep => ep.coverRepair?.stage === "title_rejected") ?? first;
        const recovery = episodes.find(ep => ep.recoveryState === "editing") ??
          episodes.find(ep => ep.recoveryState === "waiting") ??
          episodes.find(ep => ep.recoveryState) ?? first;
        const evidence = await readEditEvidence(dir);
        // A damaged checkpoint must stop this title without hiding independent tasks.
        const rebuild = await readRebuild(dir).catch(() => null);
        const batch = batchProgress(episodes);
        if (cover.coverRepair?.stage === "title_rejected") {
          batch.ready = false;
          batch.hold = cover.coverNote ?? "剧名需修改";
        }
        if (rebuild === null) {
          batch.ready = false;
          batch.hold = "重建记录无法读取，已暂停本剧。请核对本地记录和平台进度";
        }
        const status = episodes
          .filter((e) => e.auditStatus !== undefined)
          .sort((a, b) => (b.updatedAt ?? b.time) - (a.updatedAt ?? a.time))[0]?.auditStatus;
        rows.push({
          accountKey,
          accountName: first.accountName,
          uid,
          topic,
          title: first.title,
          ...removalState(latest, rebuild),
          ...auditInfo(rebuild ? 2 : status),
          dramaAuditStatus: first.dramaAuditStatus,
          dramaAuditTopic: first.dramaAuditTopic,
          dramaAuditCheckedAt: first.dramaAuditCheckedAt,
          dramaAuditNote: first.dramaAuditNote,
          dramaAuditReason: first.dramaAuditReason,
          recoveryState: recovery.recoveryState,
          recoveryNote: recovery.recoveryNote,
          recoveryIssues: recovery.recoveryIssues,
          coverIssue: cover.coverIssue,
          coverCheckedAt: cover.coverCheckedAt,
          coverNote: cover.coverNote,
          coverRepair: cover.coverRepair,
          numberCheckAt: Math.max(...episodes.map(ep => ep.numberCheckAt ?? 0)) || undefined,
          numberCheckNote: first.numberCheckNote,
          numberCheckPending: episodes.some(ep => ep.numberCheckPending),
          cleanedAt: first.cleanedAt,
          cleanedBytes: first.cleanedBytes,
          ...(rebuild ? { rebuild: rebuildProgress(rebuild) } : {}),
          count: Math.max(...episodes.map((e) => Math.max(e.count ?? e.order.length, e.position))),
          createdAt: Math.min(...episodes.map((e) => e.createdAt ?? e.time)),
          batch,
          updatedAt: Math.max(
            rebuild?.updatedAt ?? 0,
            ...episodes.map((e) => e.updatedAt ?? e.time),
          ),
          episodes: episodes.map((row) => {
            const { order: _order, ...episode } = displayEntry(row, evidence);
            return episode;
          }),
        });
      }
    }
  }
  return rows.sort(
    (a, b) =>
      a.createdAt - b.createdAt ||
      [a.accountKey, a.uid, a.topic]
        .join("/")
        .localeCompare([b.accountKey, b.uid, b.topic].join("/")),
  );
}
