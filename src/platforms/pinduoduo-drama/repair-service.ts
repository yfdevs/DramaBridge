export type RepairMode = "recent" | "backfill";
export type RepairSettings = { enabled: boolean; intervalMinutes: number; accountIds: string[]; batchPages: number };
export type RepairState = {
  running: boolean; stopping: boolean; message: string; error?: string; added: number; updated: number;
  lastSuccessAt?: string; nextRunAt?: string; accountName?: string;
  checkpoints: Record<string, { nextPage: number; creatorUid: string; updatedAt: string; source?: "reviewed-dramas" }>;
  settings: RepairSettings;
  phase?: "preparing" | "login" | "scanning" | "writing" | "completed" | "stopped" | "failed";
  pages?: number; plannedPages?: number; currentPage?: number; platformTotal?: number;
  completedAccounts?: number; totalAccounts?: number; subjectName?: string; startedAt?: string;
};
export type RepairRow = { id: number; fields: Record<string, string> };
export type RepairList = { rows: RepairRow[]; total: number; summary: Record<string, number> };
async function invoke<T>(action: string, ...args: unknown[]): Promise<T> {
  if (!window.ipcRenderer) throw new Error("改剧采集仅在桌面应用内可用");
  return window.ipcRenderer.invoke(`pinduoduo-drama:repair:${action}`, ...args) as Promise<T>;
}
export type RepairStage = "source" | "analysis" | "report" | "edit" | "save";
export type RepairQueueState = { running: boolean; message: string; completed: number; failed: number;
  accountIds?: string[]; model?: string; once?: boolean;
  task?: { resumeEdit: boolean; account: string; key: string; title: string; model: string; report?: string;
    events: Array<{ stage?: RepairStage; time: number; title: string; status: "running" | "completed" | "warning" | "failed"; detail?: string }> };
};
export const pinduoduoRepairService = {
  queueState: () => invoke<RepairQueueState>("queue-state"),
  startQueue: (once: boolean, accountIds: string[], model?: string) => invoke<RepairQueueState>("queue-start", { once, accountIds, model }),
  stopQueue: () => invoke<RepairQueueState>("queue-stop"),
  requeue: (key: string) => invoke<void>("requeue",key),
  replay: (run: string, seconds: number, key?: string) => invoke<void>("replay", { run, seconds, key }),
  openAssets: (key: string) => invoke<void>("open-assets", key),
  trace: (key: string) => invoke<string>("trace", key),
  report: (key: string) => invoke<string>("report", key),
  editVideo: (key: string) => invoke<void>("edit-video", key),
  analyze: (key: string, local: boolean) => invoke<{ reviewUrl: string } | null>("analyze", { key, local }),
  list: (input: { search?: string; status?: string; offset?: number }) => invoke<RepairList>("list", input),
  openTable: () => invoke<void>("open-table"),
  edit: (key: string, values: Record<string, string>) => invoke<void>("edit", { key, values }),
  download: (key: string) => invoke<string>("download", key),
};
