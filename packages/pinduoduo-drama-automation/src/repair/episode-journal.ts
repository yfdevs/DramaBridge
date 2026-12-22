import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendFile, lstat, mkdtemp, readFile, readdir, rename } from "node:fs/promises";
import { z } from "zod";
import { acceptedVideo } from "./episode-media.js";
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
    stage: z.enum(["generated", "saving", "saved"]),
    originalCover: z.string(),
    file: z.string(), sha: hash,
    targetCover: z.string().optional(),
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
export type Entry = z.infer<typeof entry>;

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

export async function episodeRecords(journal: string) {
  const history = await readFile(journal, "utf8").catch((e) => {
    if (e.code === "ENOENT") return "";
    throw e;
  });
  const records = new Map<string, Entry>();
  for (const line of history.split("\n").filter(Boolean)) {
    const item = entry.parse(JSON.parse(line));
    if (item.sha && item.editPlanSha && item.editPlanSha !== item.sha) {
      delete item.editPlan;
      delete item.editPlanSha;
    }
    // Older journals reset `time` during editing and publishing. Keep the first record's time.
    const createdAt = records.get(item.feedId)?.createdAt ?? item.createdAt ?? item.time;
    records.set(item.feedId, { ...item, createdAt });
  }
  return records;
}

function displayEntry(row: Entry, evidence: Map<string, string>) {
  const { previewPlan: _preview, ...entry } = row;
  const editEvidence =
    !entry.editPlan && entry.sha ? evidence.get(entry.feedId + "/" + entry.sha) : undefined;
  return { ...entry, ...(editEvidence ? { editEvidence } : {}) };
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
  const pending = [...entries].filter((ep) => !alreadyPublished(ep));
  const hold = pending.find((ep) => ep.hold)?.hold;
  const waiting = pending.filter(
    (ep) => ep.stage !== "pending_upload" || !ep.sha || !ep.declaration,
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
export async function handoffEpisode(root: string, raw: unknown, retry = false) {
  const { accountKey, uid, topic, feedId, position, sha, declaration, allowRebuild } =
    handoffSchema.parse(raw);
  const dir = join(root, accountKey, uid, topic);
  const journal = join(dir, "history.jsonl");
  const records = await episodeRecords(journal);
  const rebuild = await readRebuild(dir);
  const row = records.get(feedId);
  if (
    !row ||
    row.position !== position ||
    row.sha !== sha ||
    (row.desc &&
      (row.unbound ? episodeNumber : boundEpisodeNumber)(row.title, row.desc) !== position) ||
    (row.unbound ? !row.desc || row.order.includes(feedId) : !row.order.includes(feedId))
  )
    throw Error("验收版本或原集不匹配，请核对成片");
  if (row.auditStatus === 2 || startedDeletion(rebuild)) {
    if (allowRebuild === false) throw Error("仅授权普通补传，审核失败剧不能交接");
    if (allowRebuild !== true && (row.stage === "ready" || retry || row.allowRebuild !== true))
      throw Error("审核失败剧需确认删除原剧并重建。取得授权后请传 allowRebuild=true");
  }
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
      recoveryAttempts: 0,
      recoveryCheckedAt: undefined,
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
) {
  // Reconcile durable intents before considering another submission. Backoff is
  // persisted so restarting the app cannot turn an uncertain result into a loop.
  for (const drama of await listEpisodeHistory(root)) {
    if (stopped()) return;
    const affected = drama.episodes.filter(ep => ["upload_failed", "replacing"].includes(ep.stage) ||
      (ep.stage === "rejected" && ep.recoveryState !== "editing") ||
      (ep.stage === "approved" && ep.note?.includes("无法确认缺集位置")));
    if (!affected.length) continue;
    const attempts = Math.max(...affected.map(ep => ep.recoveryAttempts ?? 0));
    const checked = Math.max(...affected.map(ep => ep.recoveryCheckedAt ?? ep.updatedAt ?? ep.time));
    if (Date.now() - checked < Math.min(60 * 60_000, 120_000 * 2 ** Math.min(attempts, 5))) continue;
    const journal = join(root, drama.accountKey, drama.uid, drama.topic, "history.jsonl");
    // Stamp before entering the browser, including failures and process exits.
    await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({
      ...ep, recoveryCheckedAt: Date.now(), recoveryAttempts: attempts + 1,
    })));
    try {
      await run({ accountKey: drama.accountKey, uid: drama.uid, topic: drama.topic, action: "recover_task" });
    } catch (error) {
      const note = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
      await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({
        ...ep, recoveryState: "waiting", recoveryNote: "自动核对未完成：" + note,
      })));
    }
  }
  // Resolve existing held tasks serially. This step only downloads and records
  // identity evidence; newly found problem episodes still require edit acceptance.
  for (const drama of await listEpisodeHistory(root)) {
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
      note = "自动识别未完成：" + (error instanceof Error ? error.message : String(error));
    }
    const journal = join(root, drama.accountKey, drama.uid, drama.topic, "history.jsonl");
    const current = await episodeRecords(journal);
    await appendEntries(journal, [...current.values()].map(ep => ({ ...ep, numberCheckAt: Date.now(), numberCheckPending: false, numberCheckNote: note.slice(0, 1000) })));
    // Let regular uploads/reviews proceed before downloading the next held drama.
    break;
  }
  // Acceptance already fixes the file and edit plan; hand it off without a second click.
  for (const drama of await listEpisodeHistory(root)) {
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
  const rows = await listEpisodeHistory(root);
  for (const { accountKey, uid, topic, batch: progress } of rows) {
    if (stopped()) return;
    if (!progress.ready) continue;
    const journal = join(root, accountKey, uid, topic, "history.jsonl");
    const records = await episodeRecords(journal);
    const batch = queuedBatch(records.values());
    if (!batch.length || stopped()) continue;
    try {
      await run({ accountKey, uid, topic, action: "upload", batch });
    } catch (error) {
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
          row.updatedAt !== records.get(feedId)?.updatedAt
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
    const sending = episodes.filter(
      (ep) =>
        ep.stage === "sending" &&
        Date.now() - (ep.updatedAt ?? ep.time) >= (ep.note ? 10 * 60_000 : 120_000),
    );
    for (const time of new Set(sending.map((ep) => ep.time))) {
      if (stopped()) return;
      try {
        await run({ accountKey, uid, topic, action: "reconcile", time });
      } catch (error) {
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
    const journal = join(root, accountKey, uid, topic, "history.jsonl");
    for (const ep of episodes) {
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
  for (const drama of await listEpisodeHistory(root)) {
    if (stopped()) return;
    const { accountKey, uid, topic } = drama;
    const journal = join(root, accountKey, uid, topic, "history.jsonl");
    const records = [...(await episodeRecords(journal)).values()];
    const pending = records.filter((ep) => ep.stage !== "replaced");
    if (
      drama.rebuild ||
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
        })
        .parse(await run({ accountKey, uid, topic, action: "review_bindings", members }));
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
  for (const drama of await listEpisodeHistory(root)) {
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
        const evidence = await readEditEvidence(dir);
        // A damaged checkpoint must stop this title without hiding independent tasks.
        const rebuild = await readRebuild(dir).catch(() => null);
        const batch = batchProgress(episodes);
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
          recoveryState: first.recoveryState,
          recoveryNote: first.recoveryNote,
          recoveryIssues: first.recoveryIssues,
          coverIssue: first.coverIssue,
          coverCheckedAt: first.coverCheckedAt,
          coverNote: first.coverNote,
          coverRepair: first.coverRepair,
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
