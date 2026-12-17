import type { PlatformId } from "@/config/navigation";

export type CollectionAccountSettings = {
  accountName: string;
  cron: string | null;
  intervalDays?: 3;
};

export type CollectionAccountInput = CollectionAccountSettings & { accountId: string };
export type CollectionAccount = CollectionAccountInput & { anchorDate?: string };

export type CollectionLoginState = "not-logged-in" | "login-required" | "verification-required"
  | "logged-in" | "last-logged-in" | "unknown";
export type CollectionLoginStatus = { accountId: string; state: CollectionLoginState; active: boolean };

async function invoke<T>(platform: PlatformId, action: "list" | "add" | "update" | "delete" | "login" | "status", ...args: unknown[]): Promise<T> {
  if (!window.ipcRenderer) throw new Error("请在桌面应用中管理采集账号");
  return window.ipcRenderer.invoke(`${platform}:collection-accounts:${action}`, ...args);
}

export const collectionAccounts = {
  list: (platform: PlatformId) => invoke<CollectionAccount[]>(platform, "list"),
  add: (platform: PlatformId, account: CollectionAccountInput) => invoke<CollectionAccount[]>(platform, "add", account),
  update: (platform: PlatformId, accountId: string, settings: CollectionAccountSettings) =>
    invoke<CollectionAccount[]>(platform, "update", accountId, settings),
  delete: (platform: PlatformId, accountId: string) => invoke<CollectionAccount[]>(platform, "delete", accountId),
  login: (platform: PlatformId, accountId: string) => invoke<void>(platform, "login", accountId),
  status: (platform: PlatformId) => invoke<CollectionLoginStatus[]>(platform, "status"),
};
