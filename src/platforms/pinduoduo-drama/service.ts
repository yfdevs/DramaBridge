import { createRpaTasksService } from "../shared/rpa-tasks";
import type { PinduoduoSourceSettings } from "./defaults";

export async function collectPinduoduoAccount(accountId: string): Promise<{
  collectedOn: string; creatorCount: number; dramaCount: number; playbackCount: number;
}> {
  if (!window.ipcRenderer) throw new Error("请在桌面应用中采集");
  return window.ipcRenderer.invoke("pinduoduo-drama:collection:run", accountId);
}

export type PinduoduoDramaLoginState = "login-required" | "logged-in" | "unknown";
export type PinduoduoUploadProgress = {
  title: string;
  phase: "downloading" | "uploading" | "binding" | "publishing";
  uploaded: number;
  total: number;
  published: number;
  batch?: number;
  batches?: number;
};
export type PinduoduoBackendAccount = { id?: string; name: string; creatorName: string; phone: string; enabled: boolean };
export type PinduoduoDramaAccount = { accountId: string; accountName: string; loginAccount: string; status: "ON" };

export type PinduoduoDramaConfig = PinduoduoSourceSettings & {
  accountProfileName: string;
  creatorName: string;
  browserExecutablePath: string;
  headless: string;
  runDataDir: string;
  logRetentionDays: string;
  taskPollIntervalMinutes: string;
  videoUploadTimeoutMinutes: string;
  localEpisodeVideoRoot: string;
  baiduNetdiskDownloadRetryAttempts: string;
};

export type PinduoduoDramaStoragePaths = {
  runDataDir: string;
  accountDir: string;
  userDataDir: string;
  credentialStatePath: string;
  logDir: string;
  logFilePath: string;
};

export type PinduoduoDramaStoragePathKey =
  | keyof PinduoduoDramaStoragePaths
  | "configFilePath"
  | "latestLog";

export type PinduoduoDramaConfigResult = {
  config: PinduoduoDramaConfig;
  path: string;
  storagePaths: PinduoduoDramaStoragePaths;
  restartRequired: boolean;
};

export type PinduoduoDramaServiceStatus = {
  platform: "pinduoduo-drama";
  running: boolean;
  loginState: PinduoduoDramaLoginState;
  activeUrl?: string;
  manageUrl: string;
  loginExpiredUrl: string;
  userDataDir: string;
  accountProfileName?: string;
  accountDir?: string;
  credentialStatePath?: string;
  logFilePath?: string;
  pid: number | null;
  instances?: Array<{ id: string; name: string; launched: boolean; loginState: string; uploadProgress?: PinduoduoUploadProgress }>;
  accountErrors?: Record<string, string>;
};

export type PinduoduoUploadRecord = {
  accountTaskId?: number;
  platformApplyId?: number;
  title: string;
  episodeCount?: number;
  demoUrl?: string;
  status?: string;
  stage?: string;
  errorMessage?: string;
  attempts?: number;
  uploadedBatchCount?: number;
  rawJson?: string;
  resourceSource?: "BACKEND" | "FEISHU" | "LEGACY_XLSX_ORIGINAL" | "PINDUODUO_LIST";
  resourceSourceRows?: number[];
  accountProfileName?: string;
  uploadedAt?: string;
  lastAttemptAt?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type PinduoduoUploadRecordsSummary = {
  total: number;
  pending: number;
  uploading: number;
  uploaded: number;
  failed: number;
};

export type PinduoduoUploadRecordsFilter = {
  status?: string;
  limit?: number;
  offset?: number;
};

export type PinduoduoUploadRecordsResult = {
  records: PinduoduoUploadRecord[];
  total: number;
  summary: PinduoduoUploadRecordsSummary;
};

async function invokePinduoduoDrama<T>(channel: string, ...args: unknown[]): Promise<T> {
  if (!window.ipcRenderer) {
    throw new Error("拼多多短剧服务控制仅在 Electron 应用内可用");
  }

  const result = await window.ipcRenderer.invoke(channel, ...args);
  return result as T;
}

export const pinduoduoDramaService = {
  tasks: createRpaTasksService("pinduoduo-drama:tasks"),
  allAccounts: () => invokePinduoduoDrama<PinduoduoBackendAccount[]>("pinduoduo-drama:accounts:all"),
  saveAccount: (account: PinduoduoBackendAccount) => invokePinduoduoDrama<PinduoduoBackendAccount>("pinduoduo-drama:accounts:save", account),
  listAccounts() {
    return invokePinduoduoDrama<{ accounts: PinduoduoDramaAccount[]; selectedAccountIds: string[] }>("pinduoduo-drama:accounts:list");
  },
  testSourceTable(url: string) {
    return invokePinduoduoDrama<{ sheetName: string; titleCount: number }>("pinduoduo-drama:config:test-source-table", url);
  },
  getConfig() {
    return invokePinduoduoDrama<PinduoduoDramaConfigResult>("pinduoduo-drama:config:get");
  },
  saveConfig(config: PinduoduoDramaConfig) {
    return invokePinduoduoDrama<PinduoduoDramaConfigResult>("pinduoduo-drama:config:save", config);
  },
  refreshSource() { return invokePinduoduoDrama<{ count: number }>("pinduoduo-drama:source:refresh"); },
  importSourceCsv() {
    return invokePinduoduoDrama<{ count: number; total: number; skipped: number; conflicts: string[] } | null>("pinduoduo-drama:source:import-csv");
  },
  repairTaskResources() { return invokePinduoduoDrama<{ ok: boolean }>("pinduoduo-drama:source:repair-tasks"); },
  testBrowserPath(executablePath: string) {
    return invokePinduoduoDrama<{ ok: boolean; message: string }>(
      "pinduoduo-drama:config:test-browser-path",
      executablePath,
    );
  },
  selectRunDataDir(currentPath?: string) {
    return invokePinduoduoDrama<string | null>(
      "pinduoduo-drama:config:select-run-data-dir",
      currentPath,
    );
  },
  selectLocalEpisodeVideoRoot(currentPath?: string) {
    return invokePinduoduoDrama<string | null>(
      "pinduoduo-drama:config:select-local-episode-video-root",
      currentPath,
    );
  },
  openStoragePath(key: PinduoduoDramaStoragePathKey) {
    return invokePinduoduoDrama<string>("pinduoduo-drama:config:open-storage-path", key);
  },
  status() {
    return invokePinduoduoDrama<PinduoduoDramaServiceStatus>("pinduoduo-drama:service:status");
  },
  start(selectedAccountIds: string[]) {
    return invokePinduoduoDrama<PinduoduoDramaServiceStatus>("pinduoduo-drama:service:start", selectedAccountIds);
  },
  stop() {
    return invokePinduoduoDrama<PinduoduoDramaServiceStatus>("pinduoduo-drama:service:stop");
  },
  listUploadRecords(filter?: PinduoduoUploadRecordsFilter) {
    return invokePinduoduoDrama<PinduoduoUploadRecordsResult>(
      "pinduoduo-drama:upload-records:list",
      filter,
    );
  },
  openUploadRecordsWindow() {
    return invokePinduoduoDrama<void>("pinduoduo-drama:upload-records:window:open");
  },
  retryFailedUploadRecords() {
    return invokePinduoduoDrama<{ reset: number }>(
      "pinduoduo-drama:upload-records:retry-failed",
    );
  },
  retryUploadRecord(platformApplyId: number | undefined, accountName: string, accountTaskId?: number) {
    return invokePinduoduoDrama<{ reset: number }>(
      "pinduoduo-drama:upload-records:retry-one",
      platformApplyId,
      accountName,
      accountTaskId,
    );
  },
  confirmPublication(accountName: string, id: number | undefined, published: boolean, accountTaskId?: number) {
    return invokePinduoduoDrama<void>("pinduoduo-drama:upload-records:confirm-publication", accountName, id, published, accountTaskId);
  },
};
