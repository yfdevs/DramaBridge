import type { WatchedTaskIdentity, WatchdogRecord } from "@dramabridge/automation-logging";

export type CleanupPlatform = "wechat-drama" | "taobao-drama" | "kuaishou-drama";
export type RemoteCleanupTask = {
  id: number; status?: string; rpaStatus?: string; rpaWorkerId?: string;
  rpaAttemptCount?: number; rpaClaimTime?: string; updateTime?: string;
  accountId?: string; videoAccountId?: string; lastErrorMessage?: string; rpaResultJson?: unknown;
};
export type CleanupPageResponse = { code: number; msg?: string; data?: { total?: number; data?: RemoteCleanupTask[] } };

export function cleanupPrefix(platform: CleanupPlatform) {
  return platform === "wechat-drama" ? "/dramaAiRpa" : `/dramaAiRpa/${platform.split("-")[0]}`;
}

export type CleanupRequest = (endpoint: string, body?: Record<string, unknown>) => Promise<unknown>;
// Only resume our own interrupted reset. Never retry a regular or historical failure.
const resetMarker = "巡检正在将超时任务恢复为待领取";

function taskStatus(platform: CleanupPlatform, task: RemoteCleanupTask) {
  return platform === "wechat-drama" ? task.rpaStatus : task.status;
}

export async function readCleanupTask(platform: CleanupPlatform, record: WatchedTaskIdentity, request: CleanupRequest) {
  const accountKey = platform === "wechat-drama" ? "videoAccountId" : "accountId";
  for (let page = 1; ; page++) {
    const result = await request(`${cleanupPrefix(platform)}/accountTask/page`, {
      page, pageSize: 100, [accountKey]: record.accountId,
    }) as CleanupPageResponse["data"];
    const rows = result?.data;
    if (!Array.isArray(rows)) throw new Error("任务列表响应无效");
    const task = rows.find(item => item.id === record.taskId);
    if (task) {
      if (task[accountKey] !== record.accountId) throw new Error("任务所属账号不一致");
      return task;
    }
    if (rows.length < 100 || page * 100 >= (result?.total ?? Infinity)) return;
  }
}

export function cleanupTaskState(platform: CleanupPlatform, record: WatchdogRecord, task: RemoteCleanupTask) {
  const status = taskStatus(platform, task);
  if (!status) throw new Error("任务状态缺失，暂停重置");
  const resuming = record.state === "expired" && status === "FAILED" && task.lastErrorMessage === resetMarker;
  const pending = status === "UPLOADING" || resuming;
  if (pending && (!task.rpaWorkerId || !Number.isSafeInteger(task.rpaAttemptCount) || task.rpaAttemptCount! < 1)) {
    throw new Error("任务归属字段缺失，暂停重置");
  }
  const owned = task.rpaWorkerId === record.workerId && task.rpaAttemptCount === record.attemptCount;
  // The transition to FAILED updates updateTime. It is not publishing progress.
  const progress = status === "UPLOADING" && owned ? remoteProgressTime(task) : undefined;
  if (status === "UPLOADING" && owned && progress === undefined) throw new Error("无法核实领取时间，暂停重置");
  return { pending, owned, resuming, progress };
}

export function remoteProgressTime(task: RemoteCleanupTask) {
  const claimedAt = Date.parse(task.rpaClaimTime ?? "");
  const updatedAt = Date.parse(task.updateTime ?? "");
  if (!Number.isFinite(claimedAt)) return;
  return Math.max(claimedAt, Number.isFinite(updatedAt) ? updatedAt : claimedAt);
}

/** The admin retry API takes only an ID. Fence the interruption by owner and
 * round, then re-read before every retry, including after a lost response. */
export async function resetStalledTask(platform: CleanupPlatform, record: WatchdogRecord, request: CleanupRequest) {
  if (record.state !== "expired") throw new Error("旧任务尚未停止，取消重置");
  const prefix = cleanupPrefix(platform);
  const wechat = platform === "wechat-drama";
  const read = async () => {
    const task = await readCleanupTask(platform, record, request);
    if (!task) throw new Error("未找到待重置任务，暂不写入");
    return task;
  };
  const restored = (task: RemoteCleanupTask) => {
    const status = taskStatus(platform, task);
    return status === "READY" || (status === "UPLOADING" && (task.rpaAttemptCount ?? 0) > record.attemptCount);
  };
  // Use the authenticated client even for this read. Missing credentials must
  // fail before an upload is interrupted, not halfway through the reset.
  let task = await read();
  if (restored(task)) return;
  const state = cleanupTaskState(platform, record, task);
  if (!state.owned || !state.pending || (state.progress !== undefined && state.progress > record.lastProgressAt)) {
    throw new Error("任务状态、进度或领取轮次已变更，取消本次重置");
  }
  if (!state.resuming) {
    const body = {
      workerId: record.workerId, attemptCount: record.attemptCount,
      ...(wechat ? { accountTaskId: record.taskId, rpaStatus: "FAILED" } : { taskId: record.taskId, success: false }),
      failStage: "OTHER", errorMessage: resetMarker, resultJson: task.rpaResultJson,
    };
    let interruptionError: unknown;
    try {
      if (await request(`${prefix}/rpa/report`, body) !== true) throw new Error("后台未确认结束旧轮次");
    } catch (error) { interruptionError = error; }
    task = await read();
    if (restored(task)) return;
    if (interruptionError && !cleanupTaskState(platform, record, task).resuming) throw interruptionError;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = cleanupTaskState(platform, record, task);
    if (!current.resuming || !current.owned) throw new Error("无法确认当前轮次的重置标记，停止重试");
    let retryError: unknown;
    try {
      const confirmed = wechat
        ? await request(`${prefix}/confirmRpa`, { accountTaskId: record.taskId })
        : await request(`${prefix}/accountTask/retry/${record.taskId}`);
      if (confirmed !== true) throw new Error("后台未确认恢复待领取");
    } catch (error) { retryError = error; }
    task = await read();
    if (restored(task)) return;
    if (attempt === 1) throw retryError ?? new Error("任务尚未恢复待领取，保留重置进度");
  }
}

export async function discoverGlobalCleanupTasks(
  platform: CleanupPlatform,
  baseUrl: string,
  post: (endpoint: string, body: Record<string, unknown>) => Promise<CleanupPageResponse>,
  observe: (identity: WatchedTaskIdentity, lastProgressAt: number) => void,
) {
  const prefix = cleanupPrefix(platform);
  const tasks: RemoteCleanupTask[] = [];
  // Collect all pages before reporting can change the list's page boundaries.
  for (let page = 1; ; page++) {
    const result = await post(`${prefix}/accountTask/page`, {
      page, pageSize: 100, [platform === "wechat-drama" ? "rpaStatus" : "status"]: "UPLOADING",
    });
    if (result.code !== 0) throw new Error(result.msg || "任务列表查询失败");
    const rows = result.data?.data;
    if (!Array.isArray(rows)) throw new Error("任务列表响应无效");
    tasks.push(...rows);
    if (rows.length < 100 || page * 100 >= (result.data?.total ?? Infinity)) break;
  }
  for (const task of tasks) {
    const pending = taskStatus(platform, task) === "UPLOADING";
    const accountId = platform === "wechat-drama" ? task.videoAccountId : task.accountId;
    const lastProgressAt = remoteProgressTime(task);
    if (!pending || !accountId || !task.rpaWorkerId || !Number.isInteger(task.rpaAttemptCount)
      || task.rpaAttemptCount! < 1 || lastProgressAt === undefined) continue;
    observe({ taskId: task.id, accountId, workerId: task.rpaWorkerId,
      attemptCount: task.rpaAttemptCount!, apiBaseUrl: baseUrl,
    }, lastProgressAt);
  }
}
