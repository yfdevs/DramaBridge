import {
  cleanupPrefix, cleanupTaskState, discoverGlobalCleanupTasks, readCleanupTask, resetStalledTask,
  type CleanupPageResponse, type CleanupPlatform,
} from "./stale-task-api";
import { ProgressTaskWatchdog, type WatchdogDependencies, type WatchdogRecord } from "@dramabridge/automation-logging";
import { configuredRpaBackend } from "./configured-rpa-backend";
import { createValidatedStore } from "../../core/config-store";
import { logMain } from "../../main-logger";

const monitors = new Map<CleanupPlatform, ProgressTaskWatchdog>();

async function request<T = CleanupPageResponse["data"]>(baseUrl: string, endpoint: string, body: unknown) {
  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}${endpoint}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const result = await response.json() as { code: number; msg?: string; data?: T };
  if (result.code !== 0) throw new Error(result.msg || `API code=${result.code}`);
  return result;
}

export function staleTaskMonitor(platform: CleanupPlatform, config: Pick<WatchdogDependencies,
  "apiBaseUrl" | "beforeSweep" | "onReported" | "onResolved">) {
  const existing = monitors.get(platform);
  if (existing) return existing;
  const store = createValidatedStore<{ tasks: WatchdogRecord[] }>({ name: `${platform}-stalled-tasks`, defaults: { tasks: [] } });
  const prefix = cleanupPrefix(platform);
  const monitor = new ProgressTaskWatchdog({
    ...config,
    beforeSweep: async () => {
      try { await config.beforeSweep?.(); }
      catch (error) { logMain("warn", `${platform} 本地记录恢复失败，继续扫描后台全部账号`, error); }
      const baseUrl = config.apiBaseUrl();
      await discoverGlobalCleanupTasks(platform, baseUrl,
        (endpoint, body) => request(baseUrl, endpoint, body),
        (identity, timestamp) => monitor.observe(identity, timestamp));
    },
    load: () => store.get("tasks"),
    save: records => store.set("tasks", records),
    log: (message, details) => logMain("info", `${platform} ${message}`, details),
    inspect: async record => {
      const task = await readCleanupTask(platform, record,
        async (endpoint, body) => (await request(record.apiBaseUrl, endpoint, body)).data);
      if (!task) return;
      const state = cleanupTaskState(platform, record, task);
      if (state.progress !== undefined) monitor.observe(record, state.progress);
      return state;
    },
    reset: async record => {
      const backend = configuredRpaBackend();
      if (backend.config.baseUrl.replace(/\/+$/, "") !== record.apiBaseUrl.replace(/\/+$/, "")) {
        throw new Error("平台接口地址与全局任务服务地址不一致，无法使用该账号重置任务");
      }
      await resetStalledTask(platform, record, (endpoint, body) => backend.request(endpoint, body));
    },
    reportSuccess: async record => {
      const result = await request<boolean>(record.apiBaseUrl, `${prefix}/rpa/report`, platform === "wechat-drama" ? {
        accountTaskId: record.taskId, workerId: record.workerId, attemptCount: record.attemptCount,
        rpaStatus: "SUCCESS",
      } : {
        taskId: record.taskId, workerId: record.workerId, attemptCount: record.attemptCount,
        success: true,
      });
      if (result.data !== true) throw new Error("后台未确认成功结果");
    },
  });
  monitors.set(platform, monitor);
  return monitor;
}

// Recover ownership when a claim reached the server but its response was lost.
// Only records already persisted by this installation are considered.
export async function seedUnconfirmedClaims<T extends {
  taskId: number; accountId: string; workerId: string; attemptCount?: number;
  apiBaseUrl: string; createdAt: string; phase: string; ownerProcessId?: number;
}>(platform: "taobao-drama" | "kuaishou-drama", records: T[], monitor: ProgressTaskWatchdog, save: (record: T) => void) {
  const prefix = cleanupPrefix(platform);
  for (const record of records) {
    if (record.attemptCount || ["reported", "released", "claim-rejected"].includes(record.phase)) continue;
    if (record.ownerProcessId && record.ownerProcessId !== process.pid) {
      try { process.kill(record.ownerProcessId, 0); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
    }
    for (let page = 1; ; page++) {
      const result = await request(record.apiBaseUrl, `${prefix}/accountTask/page`, { page, pageSize: 100, accountId: record.accountId });
      const rows = result.data?.data;
      if (!Array.isArray(rows)) throw new Error("任务列表响应无效");
      const task = rows.find(item => item.id === record.taskId);
      if (task) {
        if (task.status === "UPLOADING" && task.rpaWorkerId === record.workerId && Number.isInteger(task.rpaAttemptCount) && task.rpaAttemptCount! > 0) {
          save({ ...record, attemptCount: task.rpaAttemptCount! });
          monitor.seed({ taskId: record.taskId, accountId: record.accountId, workerId: record.workerId, apiBaseUrl: record.apiBaseUrl, attemptCount: task.rpaAttemptCount! }, task.rpaClaimTime ?? record.createdAt);
        }
        break;
      }
      if (rows.length < 100 || page * 100 >= (result.data?.total ?? Infinity)) break;
    }
  }
}
