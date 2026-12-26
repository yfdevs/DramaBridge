import { createHash } from "node:crypto";
import { z } from "zod";
import type { RpaTask } from "../shared/rpa-backend";
import type { PinduoduoBackend } from "./backend";

const batchSize = 50; // approved-shortplay-cycle MAX_FILES_PER_UPLOAD_PAGE
const id = z.string().regex(/^[1-9]\d*$/);
const bound = z.object({ uid: id, topic: id, title: z.string(), count: z.int(),
  videos: z.array(z.object({ feedId: id, position: z.int().optional(), publishedAt: z.int() })) });
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const canRetry = (t: RpaTask) => t.rpaStatus === "FAILED" && !t.resultJson?.pendingPublishBatch &&
  ["DOWNLOAD", "OPEN_PAGE", "UPLOAD", "VERIFY", "BIND"].includes(t.resultJson?.stage ?? "");

function describe(t: RpaTask) {
  return { accountTaskId: t.id, title: t.originalTitle, status: t.rpaStatus, stage: t.resultJson?.stage,
    episodeCount: t.episodeCount, topic: t.resultJson?.topicId, batchNo: t.resultJson?.pendingPublishBatch,
    uploaded: t.resultJson?.uploadedBatchCount ?? 0, attempts: t.attemptCount, updatedAt: t.reportTime,
    error: t.errorMessage?.replace(/https?:\/\/\S+/g, "[地址]").slice(0, 350),
    revision: digest([t.id, t.pinduoduoAccountId, t.originalTitle, t.episodeCount, t.rpaStatus, t.resultJson,
      t.attemptCount, t.claimTime, t.reportTime]), retryable: canRetry(t) };
}

export function checkPublished(t: RpaTask, raw: unknown) {
  const data = bound.parse(raw);
  const task = describe(t);
  const { batchNo, uploaded, episodeCount } = task;
  const start = Date.parse(t.claimTime ?? ""), end = Date.parse(t.reportTime ?? "");
  if (task.status !== "CONFIRM_REQUIRED" || !batchNo || !Number.isSafeInteger(batchNo) || batchNo < 1 ||
      uploaded + 1 !== batchNo || !Number.isSafeInteger(episodeCount) || episodeCount < 1 ||
      batchNo > Math.ceil(episodeCount / batchSize) || t.resultJson?.totalBatchCount !== Math.ceil(episodeCount / batchSize))
    throw Error("批次断点不完整，无法确认");
  if (task.topic !== data.topic || task.title !== data.title ||
      data.count !== Math.min(batchNo * batchSize, episodeCount) || data.videos.length !== data.count ||
      new Set(data.videos.map(v => v.feedId)).size !== data.count ||
      data.videos.some((v, i) => v.position !== i + 1))
    throw Error("剧 ID、剧名、视频 ID 或集序与发布批次不一致");
  const members = data.videos.slice(uploaded * batchSize);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start ||
      members.some(v => v.publishedAt < start - 1000 || v.publishedAt > end + 1000))
    throw Error("本批视频发布时间与任务执行时间不符或缺少时间证据");
  return { uid: data.uid, members, proof: digest([task.revision, data]) };
}

export async function handleUploadIssue(
  repository: Pick<PinduoduoBackend, "uploadIssues" | "resolveUploadIssue">, accountId: string,
  request: Record<string, unknown>, inspect: (topic: string) => Promise<Record<string, unknown>>,
) {
  const tasks = await repository.uploadIssues(accountId);
  if (request.action === "upload_issues") {
    const offset = Number(request.offset ?? 0), limit = Number(request.limit ?? 30);
    return { total: tasks.length, nextOffset: offset + limit < tasks.length ? offset + limit : null,
      rows: tasks.slice(offset, offset + limit).map(describe) };
  }
  function select(rows: RpaTask[]) {
    const matches = rows.filter(t => t.id === request.accountTaskId && t.pinduoduoAccountId === accountId);
    if (matches.length !== 1) throw Error("找不到唯一的待处理上传任务");
    return matches[0]!;
  }
  const task = select(tasks);
  const info = describe(task);
  const retry = request.action === "retry_failed_upload";
  if (retry) {
    if (!info.retryable || request.revision !== info.revision) throw Error("任务已变化或发布状态不明，禁止重传");
  } else {
    if (info.status !== "CONFIRM_REQUIRED" || !info.topic || !id.safeParse(info.topic).success)
      throw Error("缺少待确认批次或平台剧 ID，不能按剧名推断发布结果");
    const live = await inspect(info.topic);
    let proof;
    try { proof = checkPublished(task, live); }
    catch (e) {
      if (request.action !== "inspect_publish_batch") throw e;
      return { ...info, canConfirm: false, reason: e instanceof Error ? e.message : String(e), live };
    }
    if (request.action === "inspect_publish_batch") return { ...info, canConfirm: true, ...proof };
    if (request.action !== "confirm_publish_batch" || proof.proof !== request.proof || request.batchNo !== info.batchNo)
      throw Error("发布凭证已变化，请重新核对");
  }
  if (request.confirmed !== true) throw Error("缺少操作确认");
  const fresh = select(await repository.uploadIssues(accountId));
  if (describe(fresh).revision !== info.revision) throw Error("任务已变化，请重新核对");
  await repository.resolveUploadIssue(fresh, !retry);
  return { accountTaskId: task.id, batchNo: info.batchNo, action: retry ? "retry_requested" : "confirmed_published" };
}
