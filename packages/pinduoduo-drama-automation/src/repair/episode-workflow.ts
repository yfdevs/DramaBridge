import { join } from "node:path";
import { readAuditCatalog } from "./audit-catalog.js";
import { checkMasterReceipts, masterPublication, stageMissingMasters } from "./missing-master.js";
import { uploadDraftBatch, publishBatch } from "./episode-api.js";
import { reviewEmptyTopic } from "./empty-topic.js";
import { inspectBoundVideos, inspectRepairReceipts } from "./receipt-inspection.js";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { z } from "zod";
import type { BrowserContext, Page } from "playwright";
import { acquirePinduoduoAccountBrowser } from "../app/browser-session.js";
import { pinduoduoUploadVerifyTimeoutMs } from "../app/approved-shortplay-cycle.js";
import { resolvePinduoduoCreator } from "../app/creator-account.js";
import {
  batchOrder,
  bindingMember,
  bindingRows,
  correctEpisodeNumbers,
  numberCorrection,
  reviewBindings,
} from "./episode-corrections.js";
import {
  checkReferences,
  checkUploadedVideos,
  uploadCheck,
  withReferenceNumbers,
} from "./episode-reference.js";
import { editPlanText, renderedPlan } from "./edit-plan.js";
import {
  blocksSupplement,
  checkFailedDrama,
  queueApprovedRebuild,
  rebuildFailedDrama,
} from "./rebuild.js";
import { readRebuild, startedDeletion } from "./rebuild-log.js";
import { discoverBlankEpisodes } from "./blank-episodes.js";
import { recoverRepairTask } from "./recovery.js";
import { detailAuditAlerts, coverAuditIssue } from "./audit-alerts.js";
import { openCoverEditor } from "./cover-editor.js";
import { repairDramaCover, type CoverGenerator, type CoverSynopsis } from "./cover-repair.js";
import type { RebuildResources } from "./rebuild-media.js";
import { PINDUODUO_MCN_ORIGIN } from "../shared/constants.js";
import { PinduoduoLoginRequiredError, isPinduoduoLoginRequired } from "../shared/login-required.js";
import {
  episodePaths,
  digest,
  downloadOriginal,
  renderSegments,
  stageEdit,
} from "./episode-media.js";
import {
  listTopics,
  catalogAuditReason,
  exactTopics,
  readTopic,
  createVideoLookup,
  agreements,
  audit,
  replacementOrder,
  editTopic,
} from "./episode-api.js";

import { boundEpisodeNumber, boundWorkNumber, episodeNumber } from "./episode-number.js";
import {
  alignBatchReceipts,
  expectedOrder,
  reconcileBatch,
  uploadDramaBatch,
} from "./episode-batch.js";
import {
  appendEntry,
  appendEntries,
  auditInfo,
  episodeStatus,
  batchMember,
  episode,
  episodeRecords,
  hash,
  id,
  listEpisodeHistory,
  needsEdit,
  position,
  task,
  type Entry,
} from "./episode-journal.js";
import {
  bindingSummary,
  issueHold,
  readEpisodeWorks,
  unresolvedWorks,
  type RepairDrama,
} from "./episode-works.js";

export { handoffEpisode, listEpisodeHistory, processRepairQueue } from "./episode-journal.js";

const receipt = { ...episode, newId: id };
const keep = z.union([
  z.literal("all"),
  z
    .array(z.tuple([z.number().nonnegative(), z.number().positive()]))
    .min(1)
    .max(100),
]);
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("bound_videos"), uid: id.optional(), topic: id }),
  z.object({ action: z.literal("inspect_receipts"), ...task }),
  z.object({ action: z.literal("confirm_receipts"), ...task, confirmed: z.literal(true),
    time: z.int().positive(), revision: hash }),
  z.object({ action: z.literal("audit_catalog"), uid: id, topics: z.array(id).min(1) }),
  z.object({
    action: z.literal("correct_numbers"),
    ...task,
    changes: z.array(numberCorrection).min(1).max(500),
  }),
  z.object({
    action: z.literal("review_bindings"),
    ...task,
    members: z.array(bindingMember).max(500),
  }),
  z.object({
    action: z.literal("replace_batch"),
    ...task,
    members: z.array(bindingMember).max(500),
    version: z.string().min(1).max(100),
    ids: z.tuple([z.number().int().positive(), z.number().int().positive()]),
    agreed: z.literal(true),
    order: z.array(id).min(1).max(100000),
  }),
  z.object({ action: z.literal("check_login") }),
  z.object({
    action: z.literal("verify_uploads"),
    ...task,
    members: z.array(uploadCheck).min(1).max(50),
  }),
  z.object({
    action: z.literal("references"),
    ...task,
    matches: z
      .array(z.strictObject({ feedId: id, position }))
      .min(1)
      .max(30),
  }),
  z.object({
    action: z.literal("next"),
    target: z
      .union([
        z.strictObject({ title: z.string().trim().min(1).max(160) }),
        z.strictObject({ ...task, positions: z.array(position).min(1).max(200).optional() }),
      ])
      .optional(),
  }),
  z.object({
    action: z.literal("find"),
    uid: id.optional(),
    cursor: z.string().max(4096).optional(),
    title: z.string().trim().max(160).optional(),
  }),
  z.object({
    action: z.literal("list"),
    uid: id.optional(),
    cursor: z.string().max(4096).optional(),
    title: z.string().trim().max(160).optional(),
  }),
  z.object({ action: z.literal("get"), ...task, includeBindings: z.boolean().optional() }),
  z.object({ action: z.literal("review_drama"), ...task }),
  z.object({ action: z.literal("discover_numbers"), ...task }),
  z.object({ action: z.literal("recover_task"), ...task }),
  z.object({ action: z.literal("inspect_cover"), ...task }),
  z.object({ action: z.literal("repair_cover"), ...task }),
  z.object({ action: z.literal("renew_cover"), ...task, expectedSha: hash, confirmed: z.literal(true) }),
  z.object({
    action: z.literal("create"),
    ...task,
    positions: z.array(position).min(1).max(200).optional(),
  }),
  z.object({
    action: z.literal("download"),
    ...task,
    positions: z.array(position).min(1).max(200).optional(),
  }),
  z.object({
    action: z.literal("prepare"),
    ...task,
    position: position.optional(),
    feedId: id.optional(),
    keep: keep.optional(),
    reviewed: hash.optional(),
    editPlan: editPlanText.optional(),
  }),
  z.object({ action: z.literal("status"), ...episode }),
  z.object({
    action: z.literal("upload"),
    ...task,
    batch: z.array(batchMember).min(1),
  }),
  z.object({
    action: z.literal("queue_rebuild"),
    ...task,
    confirmed: z.literal(true),
    batch: z.array(batchMember).min(1),
  }),
  z.object({ action: z.literal("reconcile"), ...task, time: z.number().int().positive() }),
  z.object({ action: z.literal("review"), ...receipt }),
  z.object({
    action: z.literal("replace"),
    ...receipt,
    agreed: z.literal(true),
    version: z.string().min(1),
    ids: z.tuple([z.number().int().positive(), z.number().int().positive()]),
  }),
]);
type Options = RebuildResources & {
  userDataDir: string;
  accountKey: string;
  outputRoot: string;
  checkAccount: () => Promise<void>;
  log?: (event: string, data: Record<string, unknown>) => void;
  // Main-process capability, never accepted from the review command itself.
  canFillMissing?: () => boolean;
  claimRepairTopic?: (topic: string) => void;
  generateCover?: CoverGenerator;
  resolveCoverSynopsis?: (title: string) => Promise<CoverSynopsis>;
};

type NextRequest = Extract<z.infer<typeof schema>, { action: "next" }>;
type CatalogItem = Awaited<ReturnType<typeof listTopics>>["results"][number];

async function readDrama(
  page: Page,
  uid: string,
  topic: string,
  options: Options,
  item?: CatalogItem,
  recuts?: ReadonlyMap<string, number>,
) {
  const dir = join(options.outputRoot, hash.parse(options.accountKey), uid, topic);
  const detail = await withReferenceNumbers(dir, await readTopic(page, uid, topic));
  const catalog = item ?? (await exactTopics(page, uid, detail.topic_title)).get(topic);
  if (!catalog || catalog.topic !== topic || detail.topic_title.trim() !== catalog.title.trim())
    throw Error("剧目目录已变化，无法核实审核状态，请重新查询");
  const drama = await readEpisodeWorks(page, uid, detail, catalog.count, recuts);
  options.log?.("读取短剧详情", { topic, title: detail.topic_title, auditStatus: catalog.status,
    count: catalog.count, bound: detail.order.length, reason: catalogAuditReason(catalog) });
  return { ...drama, catalog };
}

function missingBindingNote(plan: { matched: number; count: number; missing: number[] }) {
  return "原剧未绑定，已匹配 " + plan.matched + "/" + plan.count +
    " 集。第 " + plan.missing.slice(0, 20).join("、") + " 集缺少可绑定的过审作品，未提交";
}

async function inspectEmptyBinding(page: Page, uid: string, detail: Awaited<ReturnType<typeof readDrama>>, log: Options["log"]) {
  try {
    const plan = await reviewEmptyTopic(page, uid, detail, detail.catalog.count, detail.catalog.status, [], log);
    return { matched: plan.matched, count: plan.count, missing: plan.missing,
      note: plan.order ? "原剧未绑定，已匹配全部过审作品，可核对集序后绑定" : missingBindingNote(plan) };
  } catch (error) {
    if (isPinduoduoLoginRequired(error)) throw error;
    log?.("空剧核对中断", { title: detail.topic_title, error: error instanceof Error ? error.message : String(error) });
    return { note: "原剧未绑定，" + (error instanceof Error ? error.message : "可用作品待核对") };
  }
}

function selection(drama: RepairDrama, positions: number[]) {
  const sources = new Map(drama.sources.map((ep) => [ep.position, ep]));
  return [...new Set(positions)].map((n) => {
    const ep = sources.get(n);
    if (!ep)
      throw Error(
        "第 " +
          n +
          " 集" +
          (drama.duplicates.includes(n) ? "对应多条同名作品" : "没有唯一匹配的作品名称") +
          "，请核对原视频",
      );
    return ep;
  });
}

async function pickRepair(
  page: Page,
  options: Options,
  uid: string,
  target: NextRequest["target"],
) {
  const history = (await listEpisodeHistory(options.outputRoot)).filter(
    (r) => r.accountKey === options.accountKey && r.uid === uid,
  );
  const paused: { topic: string; title: string; reason: string }[] = [];
  // While AI moves on, a partially published new topic can already appear in
  // the catalog. Its still-missing episodes must not become fresh repair tasks.
  const rebuilding = history.filter(
    (r) =>
      r.mode === "rebuild" &&
      (r.batch.ready || (startedDeletion(r.rebuild) && r.rebuild?.phase !== "done")),
  );
  function skippedRebuild(row: (typeof history)[number]) {
    return {
      action: "skip" as const,
      ...auditInfo(2),
      topic: row.topic,
      title: row.title,
      count: row.count,
      rebuild: row.rebuild,
      reason: "本剧已有整剧重建任务，请在改剧详情核对进度",
      unresolved: [],
      duplicates: [],
      tips: [],
    };
  }
  async function pick(topic: string, item?: CatalogItem, requested?: number[]) {
    const unfinished = rebuilding.find(
      (r) =>
        r.topic === topic || r.rebuild?.newTopic === topic || r.title.trim() === item?.title.trim(),
    );
    if (unfinished) return skippedRebuild(unfinished);
    const detail = await readDrama(page, uid, topic, options, item);
    const previous = history.find((r) => r.topic === topic);
    const entries = previous?.episodes ?? [];
    const unresolved = unresolvedWorks(detail, entries);
    const pending = entries.filter(needsEdit);
    const done = new Set(entries.filter((e) => !needsEdit(e)).flatMap((e) => [e.feedId, e.newId]));
    if (
      pending.length &&
      (previous?.title !== detail.topic_title ||
        pending.some(
          (ep) =>
            !detail.sources.some((f) => f.feedId === ep.feedId) &&
            !unresolved.some((f) => f.feedId === ep.feedId),
        ))
    )
      throw Error("当前任务有原视频已变化，请核对作品管理后再继续");
    const positions =
      requested ??
      detail.sources
        .filter(
          (f) => !done.has(f.feedId) && (f.reason || pending.some((e) => e.feedId === f.feedId)),
        )
        .map((f) => f.position);
    const tips = [item?.tip, item?.failure].filter(Boolean);
    if (!positions.length && !entries.some((e) => e.hold && !unresolved.length)) {
      if (detail.catalog.empty && detail.catalog.status === 0 && !detail.order.length &&
          !entries.length && !unresolved.length && !detail.duplicates.length) {
        const binding = await inspectEmptyBinding(page, uid, detail, options.log);
        return { action: "skip" as const, ...auditInfo(0), title: detail.topic_title, topic,
          count: detail.catalog.count, tips, reason: binding.note, binding, unresolved, duplicates: detail.duplicates };
      }
      return {
        action: "skip" as const,
        ...auditInfo(detail.catalog.status),
        title: detail.topic_title,
        topic,
        count: detail.count,
        tips,
        reason:
          issueHold(unresolved) ??
          (detail.catalog.status === 2 &&
          entries.length &&
          entries.every((e) => e.stage === "approved")
            ? "旧任务已单独补传，需在改剧详情核对后转入整剧重建"
            : detail.sources.some((e) => e.reason)
              ? "问题集已交接"
              : "没有明确的问题集"),
        unresolved,
        duplicates: detail.duplicates,
      };
    }
    return {
      action: "next" as const,
      topic,
      detail,
      positions,
      resumed: !!pending.length,
      tips,
      paused,
    };
  }
  if (target && "title" in target) {
    const { title } = target;
    const unfinished = rebuilding.find((r) => r.title.trim() === title.trim());
    if (unfinished) return skippedRebuild(unfinished);
    const matches = await exactTopics(page, uid, title);
    if (matches.size !== 1)
      return {
        action: "skip" as const,
        title,
        reason: matches.size ? "同名剧目，请核对剧 ID" : "未找到该剧",
        topics: [...matches.keys()],
      };
    const item = [...matches.values()][0]!;
    return pick(item.topic, item);
  }
  const active = history.find((r) => !r.batch.hold && r.episodes.some(needsEdit));
  if (target && target.uid !== uid) throw Error("指定达人与当前账号不一致");
  if (active && target && target.topic !== active.topic)
    throw Error("请先完成《" + active.title + "》的改剧任务");
  if (target) return pick(target.topic, undefined, target.positions);
  // An older task can consist entirely of videos whose names are now missing.
  // Report it once per scan and keep looking for a drama with usable originals.
  const visited = new Set<string>();
  for (const row of history) {
    if (row.batch.hold) {
      visited.add(row.topic);
      paused.push({ topic: row.topic, title: row.title, reason: row.batch.hold });
    } else if (row.episodes.some(needsEdit)) {
      visited.add(row.topic);
      const next = await pick(row.topic);
      if (next.action === "next") return next;
      paused.push({ topic: row.topic, title: next.title, reason: next.reason });
    }
  }
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const data = await listTopics(page, uid, undefined, cursor);
    for (const item of data.results) {
      if (visited.has(item.topic)) continue;
      visited.add(item.topic);
      const next = await pick(item.topic, item);
      if (next.action === "next") return next;
      if (next.unresolved.length || item.empty)
        paused.push({ topic: item.topic, title: next.title, reason: next.reason });
    }
    if (!data.next) break;
    if (seen.has(data.next)) throw Error("剧目分页重复，请刷新");
    seen.add(data.next);
    cursor = data.next;
  } while (cursor);
  return { action: "empty" as const, paused };
}

type PrepareInput = Extract<z.infer<typeof schema>, { action: "prepare" }>;

async function prepareEdition(
  input: PrepareInput,
  record: Entry,
  workDir: string,
  selectedFile: string | undefined,
  save: (item: Entry) => Promise<unknown>,
) {
  const { feedId, position } = record;
  if (input.editPlan && (!input.position || !input.feedId))
    throw Error("填写修改方案需指定集号和原视频 ID");
  if (input.position && input.position !== position) throw Error("原视频集号已变化，请重新核对");
  const { source, video } = await episodePaths(
    workDir,
    record.title,
    position,
    !record.versionConflict && ["rejected", "upload_failed"].includes(record.stage) ? record.sha : undefined,
  );
  if (input.feedId && input.feedId !== feedId) throw Error("原视频已变化");
  if (
    record.stage &&
    record.stage !== "queued" &&
    record.stage !== "downloaded" &&
    record.stage !== "ready" &&
    record.stage !== "pending_upload" &&
    !(record.versionConflict && ["review", "approved"].includes(record.stage)) &&
    record.stage !== "rejected" &&
    record.stage !== "upload_failed"
  )
    throw Error("该集已有发布记录，请先核对");
  let timing: Awaited<ReturnType<typeof renderSegments>> | undefined;
  if (input.keep) {
    if (!input.position || !input.feedId || selectedFile) throw Error("剪辑需明确原视频 ID 和集号");
    if (await stat(video).catch(() => null)) throw Error("成片已存在，请先保留旧版");
    timing = await renderSegments(source, video, input.keep);
  }
  if (!selectedFile && !(await stat(video).catch(() => null))) {
    return { position, feedId, source, video, stage: "todo" };
  }
  const candidate = selectedFile ?? video;
  const sha = await digest(candidate);
  if (record.stage === "pending_upload" && sha === record.sha)
    throw Error("本版已交接，请勿重复验收");
  if (["review", "approved"].includes(record.stage) && sha !== record.versionConflict)
    throw Error("已有补传回执，只能选择当前变更的成片");
  const generated = timing && input.keep ? renderedPlan(input.keep, timing) : undefined;
  const editPlan =
    input.editPlan ??
    generated ??
    (record.previewPlan?.sha === sha
      ? record.previewPlan.text
      : record.editPlanSha === sha
        ? record.editPlan
        : undefined);
  if (!selectedFile && input.reviewed !== sha) {
    // A preview may describe a new cut, but must never change an accepted version.
    if (
      record.stage === "downloaded" &&
      !input.reviewed &&
      (record.editPlan !== editPlan || (editPlan && record.editPlanSha !== sha))
    ) {
      await save({ ...record, editPlan, editPlanSha: editPlan ? sha : undefined });
    }
    if (
      record.stage !== "downloaded" &&
      editPlan &&
      !input.reviewed &&
      (record.previewPlan?.sha !== sha || record.previewPlan.text !== editPlan)
    )
      await save({ ...record, previewPlan: { sha, text: editPlan } });
    return {
      position,
      feedId,
      video,
      sha,
      editPlan,
      requiresEditPlan: !editPlan,
      ...timing,
      stage: "preview",
    };
  }
  if (!selectedFile && (!input.position || input.feedId !== feedId))
    throw Error("请明确复看的集号和原视频 ID");
  if (!editPlan)
    throw Error("本版成片缺少修改方案，请用 editPlan 写明原片时间、具体改动和原因后再验收");
  const staged = await stageEdit(workDir, candidate, record.title, position);
  if (staged.sha !== sha) throw Error("复核期间文件变化");
  const latest = (await episodeRecords(join(workDir, "..", "history.jsonl"))).get(feedId);
  if (!latest || latest.stage !== record.stage || latest.sha !== record.sha || latest.newId !== record.newId ||
      latest.versionConflict !== record.versionConflict)
    throw Error("验收期间任务或成片变化，请刷新后重新核对");
  if (record.stage === "rejected" && record.sha === sha) throw Error("该版本已被拒绝，请重新剪辑");
  await save({
    feedId,
    position,
    title: record.title,
    auditStatus: record.auditStatus,
    dramaAuditReason: record.dramaAuditReason,
    // Approval to remove a failed drama belongs to the handed-off edit only.
    allowRebuild: false,
    priorReceipt: record.priorReceipt,
    order: record.order,
    count: record.count,
    desc: record.desc,
    unbound: record.unbound,
    reason: record.reason,
    accountName: record.accountName,
    hold: record.hold,
    stage: "ready",
    editPlan,
    editPlanSha: editPlan ? sha : undefined,
    sha,
    time: Date.now(),
  });
  return {
    position,
    feedId,
    sha,
    editPlan,
    ...auditInfo(record.auditStatus),
    stage: "ready",
    video: staged.file,
  };
}

// A preview or an acceptance uses a known local file, not a fresh scan of every
// work on the account. Publishing still rechecks the live drama and login.
async function localEpisode(
  options: Options,
  input: PrepareInput | Extract<z.infer<typeof schema>, { action: "status" }>,
  selectedFile?: string,
): Promise<Record<string, unknown> | undefined> {
  if (!input.feedId || !input.position) return;
  const dir = join(options.outputRoot, hash.parse(options.accountKey), input.uid, input.topic);
  const journal = join(dir, "history.jsonl");
  const row = (await episodeRecords(journal)).get(input.feedId);
  if (row && row.position !== input.position) throw Error("原视频集号不匹配，请核对作品名称");
  if (input.action === "status") return episodeStatus(dir, row);
  if (startedDeletion(await readRebuild(dir))) throw Error("已进入整剧重建，禁止更换验收版本");
  if (
    !row?.desc ||
    (row.unbound ? episodeNumber : boundEpisodeNumber)(row.title, row.desc) !== input.position
  )
    return;
  const result = await prepareEdition(input, row, join(dir, row.feedId), selectedFile, (entry) =>
    appendEntry(journal, entry),
  );
  return { folder: dir, results: [result] };
}

export async function runEpisodeCommand(
  options: Options,
  raw: unknown,
  selectedFile?: string,
): Promise<Record<string, unknown>> {
  const input = schema.parse(raw);
  if (input.action === "status" || input.action === "prepare") {
    const local = await localEpisode(options, input, selectedFile);
    if (local) return local;
  }
  // Keep the browser beyond the ten-minute audit interval so polling can reuse it.
  const browser = await acquirePinduoduoAccountBrowser(options.userDataDir, options, options.keepBrowserOpen ? -1 : 30 * 60_000);
  return runEpisodeInBrowser(browser, options, input, selectedFile);
}

// Only reuse tabs created by this workflow. Concurrent worker commands get their own page.
const idleRepairPages = new WeakMap<BrowserContext, Page>();

export async function runEpisodeInBrowser(
  browser: Awaited<ReturnType<typeof acquirePinduoduoAccountBrowser>>,
  options: Options,
  request: z.infer<typeof schema>,
  selectedFile?: string,
): Promise<Record<string, unknown>> {
  const { context } = browser;
  let page: Page | undefined, retain: Page | undefined;
  let dramaAuditReason: string | undefined;
  const uploadPages: Page[] = [];
  try {
    const idle = idleRepairPages.get(context);
    idleRepairPages.delete(context);
    page =
      idle && !idle.isClosed() && idle.url().startsWith(PINDUODUO_MCN_ORIGIN + "/")
        ? idle
        : await context.newPage();
    options.log?.("核验登录账号", {});
    const creator = await resolvePinduoduoCreator(context, options, page).catch((error) => {
      if (error instanceof Error && error.name === "TimeoutError")
        throw Error("未能确认拼多多账号，请检查网络或到「改剧 → 改剧账号」完成登录和验证。", {
          cause: error,
        });
      throw error;
    });
    const uid = String(creator.anchor_uid);
    await options.onLoginState?.("logged-in");
    if (request.action === "check_login") {
      return { verified: true, uid, creatorName: creator.anchor_name };
    }
    if ("uid" in request && request.uid && request.uid !== uid)
      throw Error("配置达人已变化，请重新选择账号");
    const verify = async () => {
      await options.checkAccount();
      if (String((await resolvePinduoduoCreator(context, options, page)).anchor_uid) !== uid)
        throw Error("当前登录达人发生变化");
    };
    const refreshCover = request.action === "renew_cover" || request.action === "inspect_cover";
    const creatorPage = refreshCover || ["review", "replace", "list", "audit_catalog"].includes(request.action)
      ? "shortplayManage"
      : "manage";
    // Read endpoints share the signed client. Stay on the current creator page
    // instead of bouncing between works and short-play management for every query.
    const current = new URL(page.url());
    if (refreshCover || current.origin !== PINDUODUO_MCN_ORIGIN ||
        !current.pathname.startsWith("/home/creator/") ||
        current.searchParams.getAll("uid").length !== 1 || current.searchParams.get("uid") !== uid)
      await page.goto(PINDUODUO_MCN_ORIGIN + "/home/creator/" + creatorPage + "?uid=" + uid, {
        waitUntil: "load",
      });
    const input =
      request.action === "next" ? await pickRepair(page, options, uid, request.target) : request;
    if (input.action === "next") options.claimRepairTopic?.(input.topic);
    if (input.action === "empty")
      return {
        state: "empty",
        accountKey: options.accountKey,
        uid,
        message: "没有可自动处理的问题集",
        paused: input.paused,
      };
    if (input.action === "audit_catalog") return await readAuditCatalog(page, uid, input.topics);
    if (input.action === "list") {
      const result = await listTopics(page, uid, input.title, input.cursor);
      return {
        ...result,
        results: result.results.map((item) => ({ ...item, ...auditInfo(item.status) })),
      };
    }
    if (input.action === "skip") {
      const { action: _action, ...info } = input;
      return { state: "skipped", accountKey: options.accountKey, uid, ...info };
    }
    if (input.action === "find") {
      const data = await listTopics(page, uid, input.title, input.cursor);
      const results = [];
      for (const item of data.results) {
        const detail = await readDrama(page, uid, item.topic, options, item);
        const issues = detail.sources
          .filter((ep) => ep.reason)
          .map(({ position, feedId, reason }) => ({ position, feedId, reason }));
        if (
          issues.length ||
          detail.unresolved.length ||
          item.status === 2 ||
          item.tip ||
          item.failure
        )
          results.push({
            ...item,
            ...auditInfo(item.status),
            count: detail.count,
            issues,
            ...(detail.unresolved.length ? { unresolved: detail.unresolved } : {}),
            ...(detail.duplicates.length ? { duplicates: detail.duplicates } : {}),
          });
      }
      return {
        uid,
        accountKey: options.accountKey,
        results,
        next: data.next,
        scanned: data.results.length,
      };
    }
    const { topic } = input;
    if (input.action === "bound_videos") return await inspectBoundVideos(page, uid, topic);
    const dir = join(options.outputRoot, hash.parse(options.accountKey), uid, topic);
    const journal = join(dir, "history.jsonl");
    if (input.action === "inspect_receipts" || input.action === "confirm_receipts")
      return await inspectRepairReceipts(page, uid, topic, dir, journal, verify,
        input.action === "confirm_receipts" ? input : undefined);
    const records = await episodeRecords(journal);
    const titleBlock = [...records.values()].find(ep => ep.coverRepair?.stage === "title_rejected");
    if (titleBlock && ["repair_cover", "renew_cover", "recover_task", "queue_rebuild", "upload",
        "replace", "replace_batch", "correct_numbers"].includes(input.action))
      throw Error(titleBlock.coverNote ?? "剧名需修改，已暂停提交");
    if (input.action === "inspect_cover" || input.action === "repair_cover" || input.action === "renew_cover") {
      const checkpoint = await readRebuild(dir);
      if (startedDeletion(checkpoint) && checkpoint?.phase !== "done") throw Error("重建尚未完成，暂不修改封面");
      const target = checkpoint?.newTopic ?? topic;
      const detail = await readTopic(page, uid, target);
      if (records.size && [...records.values()].some(ep => ep.title !== detail.topic_title)) throw Error("封面任务剧名已变化");
      await verify();
      if (input.action === "renew_cover") {
        const catalog = (await exactTopics(page, uid, detail.topic_title)).get(target);
        if (!catalog || ![0, 1, 2].includes(catalog.status) || /审核中|正在审核/.test(catalogAuditReason(catalog) ?? ""))
          throw Error("未确认原剧审核已结束，暂不更换封面");
      }
      if (input.action !== "inspect_cover") return await repairDramaCover({
        page, uid, dir, journal, detail, verify, generate: options.generateCover,
        expectedSha: input.action === "renew_cover" ? input.expectedSha : undefined,
      });
      const editor = await openCoverEditor(page, uid, target, detail.topic_title);
      const alerts = [...new Set([...detailAuditAlerts(detail), ...editor.alerts])];
      const issue = coverAuditIssue(alerts);
      await appendEntries(journal, [...records.values()].map(ep => ({ ...ep,
        coverIssue: issue, coverCheckedAt: Date.now(), coverNote: undefined,
        dramaAuditReason: alerts.join("；") || ep.dramaAuditReason,
      })));
      return { uid, topic: target, title: detail.topic_title, auditAlerts: alerts, coverIssue: issue };
    }
    if (input.action === "review_drama") {
      const entries = [...records.values()];
      if (!entries.length || !entries.every((ep) => ["replaced", "rebuilt"].includes(ep.stage)))
        throw Error("本剧尚未完成替换或重建");
      const rebuild = await readRebuild(dir);
      const auditTopic = rebuild
        ? rebuild.phase === "done"
          ? rebuild.newTopic
          : undefined
        : topic;
      if (!auditTopic) throw Error("重建尚未完成，无法核对新剧审核");
      await verify();
      const catalog = (await exactTopics(page, uid, entries[0]!.title)).get(auditTopic);
      if (!catalog || auditInfo(catalog.status).mode === "unknown")
        throw Error("未找到目标剧的审核状态，请核对平台结果");
      const update = {
        dramaAuditTopic: auditTopic,
        dramaAuditStatus: catalog.status,
        dramaAuditCheckedAt: Date.now(),
        dramaAuditNote: undefined,
        dramaAuditReason: catalogAuditReason(catalog),
      };
      await appendEntries(
        journal,
        entries.map((ep) => ({ ...ep, ...update })),
      );
      return update;
    }
    async function save(item: Entry) {
      await mkdir(dir, { recursive: true });
      const saved = {
        reason: records.get(item.feedId)?.reason,
        dramaAuditReason: records.get(item.feedId)?.dramaAuditReason,
        ...item,
        accountName: options.accountProfileName,
      };
      await appendEntry(journal, saved);
      options.log?.("分集进度已保存", { ...saved, from: records.get(item.feedId)?.stage });
      records.set(item.feedId, saved);
      return saved;
    }
    if (input.action === "status") {
      const found = records.get(input.feedId);
      if (found && found.position !== input.position) throw Error("原集号不匹配");
      return await episodeStatus(dir, found);
    }
    if (input.action === "reconcile") return await reconcileBatch(page, uid, journal, input.time);
    if (input.action === "recover_task") return await recoverRepairTask({
      page, root: options.outputRoot, accountKey: options.accountKey, uid, topic, verify,
      readLive: () => readDrama(page!, uid, topic, options),
      identifyBlanks: drama => discoverBlankEpisodes(page!, uid, dir, drama, options,
        () => readDrama(page!, uid, topic, options), verify, true),
    });
    if (input.action === "review_bindings" && [...records.values()].some(ep => ep.stage === "replacing")) {
      const replacing = [...records.values()].filter(ep => ep.stage === "replacing");
      if (input.members.length !== replacing.length || input.members.some(member =>
        !replacing.some(ep => ep.feedId === member.feedId && ep.position === member.position && ep.newId === member.newId)))
        throw Error("待核对替换回执与原请求不一致");
      // Reviewing an uncertain edit is read-only on the platform. Reconcile its
      // durable intent instead of rejecting it forever because it is replacing.
      const result = await recoverRepairTask({
        page, root: options.outputRoot, accountKey: options.accountKey, uid, topic, verify,
        readLive: () => readDrama(page!, uid, topic, options),
        identifyBlanks: async () => { throw Error("替换回执核对不允许重新补号"); },
      });
      return { uid, topic, ...result, results: [...(await episodeRecords(journal)).values()]
        .filter(ep => input.members.some(member => member.feedId === ep.feedId))
        .map(({ feedId, position, newId, stage, note }) => ({ feedId, position, newId, stage, note })) };
    }
    if (input.action === "upload") {
      const livePage = page;
      const readLive = async () => {
        const recuts = new Map<string, number>();
        for (const member of input.batch) {
          const row = records.get(member.feedId);
          if (row?.unbound && row.stage === "pending_upload" && row.sha === member.sha &&
              row.editPlanSha === member.sha && !row.newId && row.auditStatus !== 2)
            recuts.set(row.feedId, row.position);
        }
        const live = await readDrama(livePage, uid, topic, options, undefined, recuts);
        for (const ep of live.sources) {
          if (!ep.recut) continue;
          if (live.catalog.status === 2) throw Error("剧目审核失败，暂停普通补传");
          const numbers = live.feed_list.map(feed => boundWorkNumber(live.topic_title, feed.desc, feed.title));
          const at = ep.position - 1;
          if (numbers.length !== live.catalog.count - 1 ||
              numbers.some((n, i) => n !== i + (i < at ? 1 : 2)))
            throw Error("未找到唯一对应的缺集位置，暂停新版补传");
        }
        return live;
      };
      const previous = await readRebuild(dir);
      const common = {
        dir,
        journal,
        uid,
        batch: input.batch,
        verifyAccount: verify,
        log: options.log,
        timeoutMs: pinduoduoUploadVerifyTimeoutMs(options),
        openPage: async () => {
          const tab = await context.newPage();
          uploadPages.push(tab);
          return tab;
        },
        retain: (tab?: Page) => {
          retain = tab;
        },
      };
      const original = startedDeletion(previous) ? undefined : await readLive();
      dramaAuditReason = original && catalogAuditReason(original.catalog);
      if (
        (!original || original.catalog.status === 2) &&
        input.batch.some((ep) => records.get(ep.feedId)?.allowRebuild !== true)
      )
        throw Error("未确认整剧重建，已暂停。请先核对作品，再在改剧详情确认重建");
      if (!original || original.catalog.status === 2)
        return await rebuildFailedDrama({
          ...common,
          original,
          readLive,
          topic,
          page: livePage,
          resources: options,
        });
      if (
        auditInfo(original.catalog.status).mode !== "supplement" ||
        blocksSupplement(original) ||
        input.batch.some((ep) => records.get(ep.feedId)?.auditStatus === 2)
      )
        throw Error("剧目审核状态已变化，禁止补传，请先核对原剧");
      const submitted = await uploadDramaBatch({
        ...common,
        drama: original,
        readLive: async () => {
          const fresh = await readLive();
          if (fresh.catalog.status !== original.catalog.status || blocksSupplement(fresh))
            throw Error("剧目审核状态变化，整剧停止补传");
          return fresh;
        },
      });
      if (submitted.results.length < 2) return submitted;
      // Publication is final. A lagging works list must never trigger another
      // publish. The first review retries this read before any binding.
      try {
        const results = await alignBatchReceipts(
          livePage,
          uid,
          journal,
          await episodeRecords(journal),
          submitted.results,
        );
        return { ...submitted, results };
      } catch {
        return { ...submitted, receiptPending: true };
      }
    }
    if (input.action === "review" || input.action === "replace") {
      const { feedId, position } = input;
      let row = records.get(feedId);
      if (
        !row ||
        row.position !== position ||
        !row.newId ||
        row.newId !== input.newId ||
        !["accepted", "review", "approved"].includes(row.stage)
      )
        throw Error("补传回执或审核状态不符");
      if (input.action === "review" && row.stage === "accepted") {
        const previousUrl = page.url();
        [row] = await alignBatchReceipts(page, uid, journal, records, [row]);
        if (!row?.newId) throw Error("尚未核对本集回执");
        if (page.url() !== previousUrl)
          await page.goto(PINDUODUO_MCN_ORIGIN + "/home/creator/shortplayManage?uid=" + uid, {
            waitUntil: "load",
          });
      }
      const review = await audit(page, uid, row.newId, row.time, { title: row.title, position });
      if (input.action === "replace" && row.versionConflict) throw Error("本集成片已变化，请重新验收");
      const updated = await save({ ...row, ...review });
      if (review.stage !== "approved") {
        if (input.action === "replace") throw Error("复审未通过，未替换");
        return updated;
      }
      const catalog = (await exactTopics(page, uid, row.title)).get(topic);
      if (input.action === "review" && catalog?.status === 2) return updated;
      if (
        !catalog ||
        auditInfo(catalog.status).mode !== "supplement" ||
        row.auditStatus === 2 ||
        startedDeletion(await readRebuild(dir))
      )
        throw Error("剧目审核失败或状态无法确认，禁止单集替换，请核对整剧重建");
      const protocol = await agreements(page, uid);
      if (input.action === "review") return row.versionConflict ? updated : { ...updated, protocol };
      if (
        row.stage !== "approved" ||
        protocol.version !== input.version ||
        JSON.stringify(protocol.ids) !== JSON.stringify(input.ids)
      )
        throw Error("请重新查询审核并核对当前协议");
      if ([...records.values()].some((e) => e.stage === "replacing"))
        throw Error("该剧有待核对的替换请求，请先核对平台结果");
      await verify();
      const live = await withReferenceNumbers(dir, await readTopic(page, uid, topic));
      if (
        live.topic_title !== row.title ||
        blocksSupplement(live) ||
        (await exactTopics(page, uid, row.title)).get(topic)?.status !== catalog.status
      )
        throw Error("原剧名称或审核状态已变化，请重新核对");
      const order = replacementOrder(
        live,
        expectedOrder(row, records),
        position,
        feedId,
        row.newId,
        row.unbound,
      );
      const current = (await episodeRecords(journal)).get(feedId);
      if (!current || current.newId !== row.newId || current.stage !== "approved" || current.versionConflict)
        throw Error("成片或回执已变化，已取消替换");
      retain = page;
      await save({ ...updated, stage: "replacing", replacementTargetOrder: order });
      options.log?.("准备提交绑定", { topic, orderSize: order.length });
      await editTopic(page, uid, live, order, protocol.version, protocol.ids);
      options.log?.("绑定结果已核验", { topic, orderSize: order.length });
      const result = await save({
        ...updated,
        stage: "replaced",
        insertedAt: row.unbound ? order.indexOf(row.newId) : undefined,
      });
      retain = undefined;
      return result;
    }

    const d = input.action === "next" ? input.detail : await readDrama(page, uid, topic, options);
    if (input.action === "discover_numbers") {
      if (startedDeletion(await readRebuild(dir))) throw Error("原剧已进入删除或重建流程，禁止重新补号，请先核对历史进度");
      await verify();
      let note = "自动识别未完成";
      let pending = false;
      try {
        const result = await discoverBlankEpisodes(page, uid, dir, d, options, () => readDrama(page!, uid, topic, options), verify);
        pending = result.matched > 0 || !result.total;
        note = `自动识别 ${result.matched} / ${result.total} 条。` + result.results.filter(row => row.reason).slice(0, 3).map(row => `${row.feedId}：${row.reason}`).join("；");
        return result;
      } catch (error) {
        note = "自动识别未完成：" + (error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        const current = await episodeRecords(journal);
        await appendEntries(journal, [...current.values()].map(ep => ({ ...ep, numberCheckAt: Date.now(), numberCheckPending: pending, numberCheckNote: note.slice(0, 1000) })));
      }
    }
    if (input.action === "verify_uploads") {
      await verify();
      return await checkUploadedVideos(page, uid, dir, d, records, input.members);
    }
    if (input.action === "references") {
      await verify();
      return await checkReferences(page, uid, dir, d, records, input.matches, options);
    }
    if (
      input.action === "correct_numbers" ||
      input.action === "review_bindings" ||
      input.action === "replace_batch"
    ) {
      if (
        auditInfo(d.catalog.status).mode !== "supplement" ||
        blocksSupplement(d) ||
        startedDeletion(await readRebuild(dir))
      )
        throw Error("原剧审核失败或状态未知，禁止普通补传及替换");
      await verify();
      if (input.action === "correct_numbers") {
        return await correctEpisodeNumbers(
          page,
          uid,
          dir,
          d,
          d.catalog.status,
          records,
          input.changes,
        );
      }
      const empty = d.feeds_count === 0 && !d.order.length;
      const bindingOnly = !input.members.length;
      if (bindingOnly && (!empty || records.size || await readRebuild(dir)))
        throw Error("仅无改剧记录的空剧可直接绑定已有作品，其他剧须提供全部补传回执");
      if (
        unresolvedWorks(d, records.values()).length ||
        d.duplicates.length ||
        d.sources.some((source) => source.reason && !records.has(source.feedId))
      )
        throw Error("剧中仍有重号或未核对问题作品，未替换");
      let members = bindingRows(d, records, input.members);
      if (input.action === "review_bindings")
        members = await alignBatchReceipts(page, uid, journal, records, members);
      if (input.action === "replace_batch" && members.some((ep) => ep.stage !== "approved"))
        throw Error("请先复查全剧审核和协议，再替换");
      await page.goto(PINDUODUO_MCN_ORIGIN + "/home/creator/shortplayManage?uid=" + uid, {
        waitUntil: "load",
      });
      const approved = await reviewBindings(page, uid, dir, members, records);
      const results = approved.map(({ feedId, position, newId, stage, note }) => ({
        feedId,
        position,
        newId,
        stage,
        note,
      }));
      if (approved.some((ep) => ep.stage !== "approved")) {
        if (input.action === "replace_batch") throw Error("还有作品未通过复审，未替换");
        return { uid, topic, results };
      }
      const fill = input.action === "review_bindings" && !bindingOnly && options.canFillMissing?.();
      const plan = empty
        ? await reviewEmptyTopic(page, uid, d, d.catalog.count, d.catalog.status, approved, options.log, fill)
        : undefined;
      if (plan) {
        const pending = await checkMasterReceipts(dir, d.topic_title, plan.count, plan.order, approved);
        if (fill && !plan.order) {
          const positions = plan.absent.filter(n => !pending.has(n)).slice(0, 50);
          const waiting = plan.missing.filter(n => pending.has(n));
          if (!positions.length) {
            const note = waiting.length ? "网盘补传第 " + waiting.join("、") + " 集等待过审和绑定，请核对作品状态，未重复提交"
              : missingBindingNote(plan) + "。已有作品或补传记录，不重复上传";
            return { uid, topic, results, note, missing: plan.missing };
          }
          const declaration = approved[0]?.declaration;
          if (!declaration || approved.some(row => row.declaration !== declaration))
            throw Error("同剧已过审改剧集的内容声明缺失或不一致，未自动补传");
          const selection = { dir, title: d.topic_title, count: plan.count, positions };
          const checkRunning = async () => {
            if (!options.canFillMissing?.()) throw Error("改剧服务停止，取消缺集补传");
            await verify();
          };
          await checkRunning();
          const staged = await stageMissingMasters(options, selection);
          await checkRunning();
          const files = staged.map(item => item.file);
          const declarations = files.map(() => declaration);
          const publication = masterPublication(selection, staged, declaration);
          const tab = await context.newPage();
          uploadPages.push(tab);
          retain = tab;
          options.log?.("开始上传网盘缺集草稿", { title: d.topic_title, positions });
          await uploadDraftBatch(tab, uid, files, declarations, pinduoduoUploadVerifyTimeoutMs(options));
          // Downloading and processing may take minutes. Check the current title, queue and
          // all works again before the final publish, including pending and rejected videos.
          await checkRunning();
          const fresh = await readTopic(page, uid, topic);
          if (fresh.topic_title !== d.topic_title || fresh.topic_cover !== d.topic_cover ||
              fresh.creator_type !== d.creator_type || blocksSupplement(fresh))
            throw Error("缺集处理期间短剧信息发生变化，未发布");
          const latest = await reviewEmptyTopic(page, uid, fresh, plan.count, d.catalog.status, approved, options.log, true);
          if (!positions.every(n => latest.absent.includes(n)))
            throw Error("缺集处理期间作品已变化，未重复发布");
          await publishBatch(tab, uid, files, declarations, async () => {
            await checkRunning();
            for (const item of staged) {
              if (await digest(item.file) !== item.sha) throw Error("缺集成片发生变化，未发布");
            }
            const current = bindingRows(fresh, await episodeRecords(journal), input.members);
            if (await readRebuild(dir) || current.some(row => row.stage !== "approved" || row.hold ||
                row.versionConflict || row.declaration !== declaration))
              throw Error("缺集补传前改剧记录已变更，未发布");
            await publication.before();
          }, async ids => {
            await publication.accepted(ids);
            ids.forEach((newId, i) => options.log?.("网盘缺集发布回执已保存", { position: positions[i], newId }));
          });
          retain = undefined;
          return { uid, topic, results, positions, note: "已从网盘补传第 " + positions.join("、") + " 集，等待过审后整剧绑定" };
        }
      }
      if (plan && !plan.order && bindingOnly && input.action === "review_bindings")
        return { uid, topic, results, matched: plan.matched, count: plan.count, missing: plan.missing, note: missingBindingNote(plan) };
      if (plan && !plan.order) throw Error(missingBindingNote(plan));
      const protocol = await agreements(page, uid);
      if (input.action === "review_bindings") {
        const verified = approved.map(({ feedId, position, newId }) => ({
          feedId,
          position,
          newId: newId!,
        }));
        const order = plan?.order ?? batchOrder(d, records, verified, d.catalog.count);
        return { uid, topic, results, protocol, order };
      }
      if (
        protocol.version !== input.version ||
        JSON.stringify(protocol.ids) !== JSON.stringify(input.ids)
      )
        throw Error("协议已变化，请重新核对");
      await verify();
      const live = await withReferenceNumbers(dir, await readTopic(page, uid, topic));
      const latest = (await exactTopics(page, uid, d.topic_title)).get(topic);
      if (
        !latest ||
        latest.status !== d.catalog.status ||
        latest.count !== d.catalog.count ||
        live.topic_title !== d.topic_title ||
        blocksSupplement(live)
      )
        throw Error("原剧或审核状态已变化，未替换");
      const current = await episodeRecords(journal);
      if (empty && (!latest.editable || live.feeds_count !== 0 || live.order.length ||
          live.creator_type !== d.creator_type || live.charge || live.short_play_charge_vo?.charge ||
          live.schedule_time || live.highlight_list?.length || (bindingOnly && current.size) ||
          live.topic_cover !== d.topic_cover || live.short_play_audit_status !== 0 ||
          bindingRows(live, current, input.members).some(row => row.stage !== "approved" || row.hold)))
        throw Error("待绑定短剧或回执发生变化，未提交");
      const order = plan?.order ?? batchOrder(live, current, input.members, latest.count);
      if (JSON.stringify(order) !== JSON.stringify(input.order))
        throw Error("与复核集序不一致，未替换");
      if (empty) await verify();
      if (bindingOnly) {
        // No episode journal exists in this case. Keep a durable intent even
        // when the app exits after submission but before reading the response.
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "empty-binding-intent.json"),
          JSON.stringify({ uid, topic, title: live.topic_title, order, time: Date.now() }),
          { flag: "wx", flush: true }).catch(error => {
            if (error.code === "EEXIST") throw Error("已有空剧绑定请求，请核对平台回执，未重复提交");
            throw error;
          });
      }
      retain = page;
      await appendEntries(
        journal,
        approved.map((r) => ({ ...r, stage: "replacing", replacementTargetOrder: order })),
      );
      options.log?.("准备提交绑定", { topic, orderSize: order.length });
      await editTopic(page, uid, live, order, protocol.version, protocol.ids);
      options.log?.("绑定结果已核验", { topic, orderSize: order.length });
      const saved = approved.map((r) => ({
        ...r,
        stage: "replaced" as const,
        insertedAt: r.unbound ? order.indexOf(r.newId!) : undefined,
      }));
      await appendEntries(journal, saved);
      retain = undefined;
      return {
        uid,
        topic,
        stage: "replaced",
        order,
        results: results.map((r) => ({ ...r, stage: "replaced" })),
      };
    }
    if (input.action === "queue_rebuild") {
      await verify();
      return await queueApprovedRebuild(dir, topic, d, input.batch);
    }
    const routing = auditInfo(d.catalog.status);
    const episodes = d.sources.map(({ mediaUrl: _url, publishTime: _time, ...feed }) => {
      const record =
        records.get(feed.feedId) ??
        [...records.values()].find((r) => r.stage === "replaced" && r.newId === feed.feedId);
      return {
        ...feed,
        issue: !!feed.reason,
        ...(d.feed_list.some((f) => f.feed_id === feed.feedId && f.matchedByAudio)
          ? { matchedByAudio: true }
          : {}),
        ...(record && record.position !== feed.position
          ? { recordedPosition: record.position }
          : {}),
        stage: record?.stage,
        newId: record?.newId,
        sha: record?.sha,
        note: record?.note,
        editPlan: record?.editPlan,
      };
    });
    const unresolved = unresolvedWorks(d, records.values());
    const hold = issueHold(unresolved);
    const mismatches = episodes
      .filter((ep) => ep.recordedPosition)
      .map((ep) => ({
        feedId: ep.feedId,
        position: ep.position,
        recordedPosition: ep.recordedPosition,
        desc: ep.desc,
      }));
    if (input.action === "get") {
      const binding = d.catalog.empty && d.catalog.status === 0 && !d.order.length
        ? await inspectEmptyBinding(page, uid, d, options.log) : undefined;
      const editor = input.includeBindings ? await openCoverEditor(page, uid, topic, d.topic_title) : undefined;
      const auditAlerts = [...new Set([catalogAuditReason(d.catalog), ...detailAuditAlerts(d), ...(editor?.alerts ?? [])].filter((value): value is string => !!value))];
      const reason = auditAlerts.join("；") || undefined;
      const coverIssue = coverAuditIssue(auditAlerts);
      let coverSynopsis: CoverSynopsis | undefined, coverSourceError: string | undefined;
      if (coverIssue && input.includeBindings && options.resolveCoverSynopsis) {
        try { coverSynopsis = await options.resolveCoverSynopsis(d.topic_title); }
        catch (error) { coverSourceError = error instanceof Error ? error.message : String(error); }
      }
      const changed = [...records.values()].filter(ep => ep.dramaAuditReason !== reason || !!editor);
      if (changed.length) await appendEntries(journal, changed.map(ep => ({ ...ep, dramaAuditReason: reason,
        ...(editor ? { coverIssue: coverAuditIssue(auditAlerts), coverCheckedAt: Date.now(), coverNote: undefined } : {}),
      })));
      let rebuildBlocked: string | undefined;
      if (routing.mode === "rebuild") {
        try {
          checkFailedDrama(d, topic);
        } catch (error) {
          rebuildBlocked = error instanceof Error ? error.message : String(error);
        }
      }
      return {
        uid,
        topic,
        title: d.topic_title,
        count: d.count,
        ...routing,
        dramaAuditReason: reason,
        auditAlerts,
        binding,
        coverIssue,
        coverSynopsis,
        coverSourceError,
        episodes,
        issues: episodes.filter((e) => e.issue),
        unresolved,
        duplicates: d.duplicates,
        mismatches,
        previouslyApproved: d.unresolved.filter((ep) => !unresolved.includes(ep)),
        ...(rebuildBlocked ? { rebuildBlocked } : {}),
        ...(input.includeBindings
          ? {
              bindings: await bindingSummary(page, uid, d, records.values()),
              detailAuditStatus: d.short_play_audit_status,
            }
          : {}),
      };
    }
    if (input.action === "prepare" && input.editPlan && (!input.position || !input.feedId))
      throw Error("填写修改方案需指定集号和原视频 ID");
    const targets =
      input.action === "prepare"
        ? input.position
          ? [input.position]
          : undefined
        : input.positions;
    const requested = targets ? selection(d, targets) : undefined;
    if (
      input.action === "prepare" &&
      input.feedId &&
      (!input.position || requested?.[0]?.feedId !== input.feedId)
    )
      throw Error("原视频已变化，请核对集号和视频 ID");
    // Register the complete issue set together, even when the caller only downloads
    // one episode. An interruption or a failed download must never leave a partial batch.
    if (startedDeletion(await readRebuild(dir)))
      throw Error("原剧已进入重建，禁止修改原任务或重复交接");
    const create = episodes.filter((ep) => ep.issue || targets?.includes(ep.position));
    if (!create.length) throw Error(hold ?? "未找到问题集，可指定需要修改的集号");
    const added: number[] = [],
      existing: number[] = [],
      queuedEntries: Entry[] = [];
    for (const ep of create) {
      const old = records.get(ep.feedId);
      if (ep.stage && (!old || old.position === ep.position || old.newId)) {
        if (
          old &&
          (needsEdit(old) || old.stage === "pending_upload" || old.stage === "upload_failed") &&
          (old.hold !== hold || old.auditStatus !== d.catalog.status || old.numberCheckPending)
        ) {
          const checked = { ...old, hold, auditStatus: d.catalog.status, numberCheckPending: false };
          queuedEntries.push(checked);
          records.set(ep.feedId, checked);
        }
        existing.push(ep.position);
        continue;
      }
      if (old && !needsEdit(old) && old.stage !== "upload_failed")
        throw Error("原任务的集号和作品名称不一致，请核对已交接记录");
      const entry: Entry = {
        feedId: ep.feedId,
        position: ep.position,
        order: d.order,
        count: d.count,
        auditStatus: d.catalog.status,
        dramaAuditReason: catalogAuditReason(d.catalog),
        title: d.topic_title,
        desc: ep.desc,
        unbound: ep.unbound,
        hold,
        reason: ep.reason || "用户指定",
        stage: "queued",
        time: Date.now(),
        accountName: options.accountProfileName,
      };
      queuedEntries.push(entry);
      records.set(ep.feedId, entry);
      ep.stage = "queued";
      added.push(ep.position);
    }
    if (queuedEntries.length) {
      await mkdir(dir, { recursive: true });
      await appendEntries(journal, queuedEntries);
    }
    if (input.action === "create")
      return {
        accountKey: options.accountKey,
        uid,
        topic,
        title: d.topic_title,
        ...routing,
        added,
        existing,
        unresolved,
        mismatches,
      };
    const folder = (feedId: string) => join(dir, feedId);
    const queued = episodes.filter((e) => e.stage === "queued");
    const selected = requested
      ? requested.map((f) => episodes.find((e) => e.feedId === f.feedId)!)
      : input.action === "download" && queued.length
        ? queued
        : episodes.filter((e) => e.issue);
    const results: Record<string, unknown>[] = [];
    const failures: string[] = [];
    const videoUrl = createVideoLookup(page, uid);
    if (selectedFile && (input.action !== "prepare" || !input.position || !input.feedId))
      throw Error("请选择要补传的集");
    for (const ep of selected) {
      const { feedId, position } = ep;
      const workDir = folder(feedId);
      const record = records.get(feedId);
      const info = { ...ep, reason: record?.reason || ep.reason || "用户指定" };
      if (input.action === "next" && ep.stage && !["queued", "downloaded"].includes(ep.stage)) {
        results.push(info);
        continue;
      }
      if (input.action === "prepare") {
        if (!record) throw Error("该集已有发布记录，请先核对");
        const current = {
          ...record,
          auditStatus: d.catalog.status,
          title: d.topic_title,
          order: d.order,
          count: d.count,
          desc: ep.desc,
          unbound: ep.unbound,
          hold,
        };
        results.push(await prepareEdition(input, current, workDir, selectedFile, save));
        continue;
      }
      const { source, video } = await episodePaths(
        workDir,
        d.topic_title,
        position,
        ["rejected", "upload_failed"].includes(ep.stage ?? "") ? ep.sha : undefined,
      );
      const f = d.sources.find((e) => e.feedId === feedId)!;
      try {
        options.log?.("开始下载原片", { topic, position, feedId });
        await downloadOriginal(
          (refresh) => videoUrl(d.topic_title, f, refresh),
          source,
          ep.durationMs,
        );
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error))
          .replace(/https?:\/\/\S+/gi, "[地址]")
          .split("\n")[0]!
          .slice(0, 200);
        if (/登录|权限|验证码|频繁|限流|平台码|ENOSPC|EACCES|closed/i.test(message)) throw error;
        const note = "第 " + position + " 集下载失败：" + message;
        options.log?.("原片下载失败", { topic, position, feedId, error: message });
        if (record?.stage === "queued" && record.note !== note) await save({ ...record, note });
        failures.push(note);
        results.push({ ...info, stage: "download_failed", note });
        continue;
      }
      if (!record || record.stage === "queued")
        await save({
          feedId,
          position,
          reason: ep.reason,
          auditStatus: d.catalog.status,
          title: d.topic_title,
          order: d.order,
          count: d.count,
          desc: ep.desc,
          unbound: ep.unbound,
          hold,
          stage: "downloaded",
          time: Date.now(),
        });
      results.push({
        ...info,
        note: records.get(feedId)?.note,
        stage: records.get(feedId)?.stage,
        source,
        video,
      });
    }
    if (failures.length && failures.length === results.length) throw Error(failures.join("；"));
    if (input.action === "next")
      return {
        state: !Array.from(records.values()).some(needsEdit) ? "completed" : "active",
        resumed: input.resumed,
        paused: input.paused,
        accountKey: options.accountKey,
        accountName: options.accountProfileName,
        uid,
        topic,
        title: d.topic_title,
        count: d.count,
        ...routing,
        duplicates: d.duplicates,
        unresolved,
        mismatches,
        tips: input.tips,
        folder: dir,
        results,
      };
    return { folder: dir, ...routing, results, unresolved, mismatches };
  } catch (error) {
    if (isPinduoduoLoginRequired(error)) {
      await options.onLoginState?.("login-required");
      throw error instanceof PinduoduoLoginRequiredError ? error : new PinduoduoLoginRequiredError(undefined, { cause: error });
    }
    if (dramaAuditReason && error instanceof Error) Object.assign(error, { dramaAuditReason });
    throw error;
  } finally {
    if (
      page &&
      page !== retain &&
      !page.isClosed() &&
      !idleRepairPages.has(context) &&
      !["replace", "upload"].includes(request.action) &&
      page.url().startsWith(PINDUODUO_MCN_ORIGIN + "/home/")
    ) {
      idleRepairPages.set(context, page);
      page = undefined;
    }
    if (retain && !retain.isClosed()) options.log?.("保留任务页面供核查", {});
    for (const target of [...uploadPages, page])
      if (target && target !== retain) await target.close().catch(() => undefined);
    if (retain && !retain.isClosed())
      retain.once("close", () => void browser.release().catch(() => undefined));
    else await browser.release();
  }
}
