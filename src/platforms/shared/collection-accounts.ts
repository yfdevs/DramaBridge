import type { PlatformId } from "@/config/navigation";

export type PlaybackDays = 1 | 7;

export function supportsPlaybackDays(platform: string) {
  return ["kuaishou-drama", "taobao-drama", "qq-drama", "douyin-drama"].includes(platform);
}

export type CollectionAccountSettings = {
  accountName: string;
  cron: string | null;
  intervalDays?: 3;
  customCron?: true;
  playbackDays?: PlaybackDays;
};

export type CollectionAccountInput = CollectionAccountSettings & { accountId: string };
export type CollectionAccount = CollectionAccountInput & { anchorDate?: string };

export type CollectionLoginState = "not-logged-in" | "login-required" | "verification-required" | "rate-limited"
  | "logged-in" | "last-logged-in" | "unknown";
export type CollectionLoginStatus = { accountId: string; state: CollectionLoginState; active: boolean; progress?: string };
export type CollectionResult = {
  accountId: string;
  outcome: "success" | "failed" | "skipped";
  finishedAt: number;
  lastSuccessAt?: number;
  runId: string;
  stage: string;
  message?: string;
};

async function invoke<T>(platform: PlatformId, action: "list" | "add" | "update" | "delete" | "delete-many" | "login" | "status" | "results" | "open-reports", ...args: unknown[]): Promise<T> {
  if (!window.ipcRenderer) throw new Error("请在桌面应用中管理采集账号");
  return window.ipcRenderer.invoke(`${platform}:collection-accounts:${action}`, ...args);
}

export const collectionAccounts = {
  results: (platform: PlatformId) => invoke<CollectionResult[]>(platform, "results"),
  onResult(platform: PlatformId, receive: (result: CollectionResult) => void) {
    return window.ipcRenderer?.subscribe(`${platform}:collection-accounts:result`, receive) ?? (() => {});
  },
  onLoginState(platform: PlatformId, receive: (status: Pick<CollectionLoginStatus, "accountId" | "state">) => void) {
    return window.ipcRenderer?.subscribe(`${platform}:collection-accounts:login-state`, receive) ?? (() => {});
  },
  onProgress(platform: PlatformId, receive: (event: Pick<CollectionLoginStatus, "accountId" | "progress">) => void) {
    return window.ipcRenderer?.subscribe(`${platform}:collection-accounts:progress`, receive) ?? (() => {});
  },
  onChange(platform: PlatformId, refresh: () => void) {
    return window.ipcRenderer?.subscribe(`${platform}:collection-accounts:changed`, refresh) ?? (() => {});
  },
  openReports: (platform: PlatformId) => invoke<void>(platform, "open-reports"),
  list: (platform: PlatformId) => invoke<CollectionAccount[]>(platform, "list"),
  add: (platform: PlatformId, account: CollectionAccountInput) => invoke<CollectionAccount[]>(platform, "add", account),
  update: (platform: PlatformId, accountId: string, settings: CollectionAccountSettings) =>
    invoke<CollectionAccount[]>(platform, "update", accountId, settings),
  delete: (platform: PlatformId, accountId: string) => invoke<CollectionAccount[]>(platform, "delete", accountId),
  deleteMany: (platform: PlatformId, ids: string[]) => invoke<CollectionAccount[]>(platform, "delete-many", ids),
  login: (platform: PlatformId, accountId: string) => invoke<void>(platform, "login", accountId),
  status: (platform: PlatformId) => invoke<CollectionLoginStatus[]>(platform, "status"),
};
