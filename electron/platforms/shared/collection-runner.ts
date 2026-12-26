import { collectionAccountServices } from "./collection-accounts";
import { scheduleCollectionKeepAlive, type SessionProbe } from "./collection-keep-alive";
import { syncCollectionTimers } from "./collection-schedule";
import { subscribeIpcEvent } from "../../ipc/registry";
import { verifiedCollectionSession, type CollectionTarget } from "./collection-session";
import { invalidateLoginCheck } from "./collection-login-status";

import type { APIRequestContext, Page } from "playwright";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { readGlobalAppConfig } from "../../global-app-config";
import { trpcIpc } from "../../ipc";
import { logMain } from "../../main-logger";
import { validAccountProfileId } from "./account-profiles";
import { createCollectionQueue } from "./collection-queue";
import { openCollectionReports, saveCollectionReport } from "./collection-files";
import { CollectionBackend } from "./collection-backend";

export type { CollectionTarget };

type Collector<T> = {
  platform: "iqiyi-drama" | "kuaishou-drama" | "baidu-drama" | "taobao-drama" | "pinduoduo-drama" | "tencent-huolong-drama" | "weibo-drama" | "qq-drama" | "douyin-drama";
  label: string;
  origin: string;
  resolve: (id: string) => CollectionTarget;
  keepAlive: SessionProbe;
  waitForWorkspace?: boolean;
  loginExpired?: (error: unknown) => boolean;
  download: (api: APIRequestContext, account: CollectionAccount, tab: Page | undefined, progress: (label: string) => void) => Promise<T>;
  exportJson?: (account: CollectionAccount, data: T) => Promise<object | null>;
  upload: (backend: CollectionBackend, account: CollectionAccount, data: T, progress: (label: string) => void) => Promise<object>;
};

export function registerCollectionRunner<T>(list: () => CollectionAccount[], options: Collector<T>) {
  const accounts = collectionAccountServices.get(options.platform);
  if (!accounts) throw Error(options.label + "未注册采集账号");
  const running = new Set<string>();
  let stopped = false;
  const enqueue = createCollectionQueue();
  const run = async (id: unknown, interactive = false, exportJson?: Collector<T>["exportJson"],
    due?: (account: CollectionAccount) => boolean) => {
    const account = list().find(item => item.accountId === id);
    if (!account || !validAccountProfileId(account.accountId)) throw new Error(options.label + "采集账号无效");
    const { accountId } = account;
    if (running.has(accountId)) throw new Error("该账号正在采集，请稍后再试");
    running.add(accountId);
    const started = Date.now();
    let stage: string | undefined;
    let slow: NodeJS.Timeout | undefined;
    const progress = (label: string) => {
      if (label === stage) return;
      stage = label;
      accounts.setProgress(accountId, label);
      clearTimeout(slow);
      if (label === "待登录" || label === "待验证") return;
      // A slow write may still succeed. Report the delay without replaying it.
      slow = setTimeout(() => {
        logMain("warn", options.label + "采集步骤已等待 60 秒", {
          accountId, stage, elapsedMs: Date.now() - started,
        }, "collection");
      }, 60_000).unref();
    };
    try {
      progress("排队中…");
      return await enqueue(async () => {
        const latest = list().find(row => row.accountId === accountId);
        if (stopped || !latest || (due && !due(latest))) {
          if (interactive) throw new Error("采集已取消或账号已变更");
          return;
        }
        return execute(latest, interactive, progress, exportJson);
      });
    } catch (error) {
      logMain("error", options.label + "采集失败", {
        accountId, stage, elapsedMs: Date.now() - started, message: String(error),
      }, "collection");
      throw error;
    } finally {
      clearTimeout(slow);
      running.delete(accountId);
      accounts.setProgress(accountId);
    }
  };

  const execute = async (account: CollectionAccount, interactive: boolean, progress: (label: string) => void,
    exportJson?: Collector<T>["exportJson"]) => {
    const { accountId } = account;
    progress("检测中…");
    const target = options.resolve(accountId);
    const current = () => !stopped && list().some(row => row.accountId === accountId)
      && options.resolve(accountId).credentialStatePath === target.credentialStatePath;
    let backend: CollectionBackend | undefined;
    if (!exportJson) {
      const { collectionBaseUrl, collectionUsername, collectionPassword } = readGlobalAppConfig();
      backend = CollectionBackend.shared(collectionBaseUrl, collectionUsername, collectionPassword, saveCollectionReport);
    }
    const { api, tab } = await verifiedCollectionSession(accountId, target, options, accounts, interactive, current, progress);
    let data: T;
    try {
      invalidateLoginCheck(target.credentialStatePath, tab);
      accounts.rememberLogin(accountId);
      progress("连接中…");
      await backend?.login();
      if (!current()) throw new Error("采集已取消或账号已变更");
      progress("采集中…");
      data = await options.download(api, account, tab, progress);
    } catch (error) {
      if (options.loginExpired?.(error)) {
        invalidateLoginCheck(target.credentialStatePath, tab);
        accounts.rememberLogin(accountId, "login-required");
      }
      throw error;
    } finally {
      await api.dispose();
    }
    if (!current()) throw new Error("采集已取消或账号已变更");
    if (exportJson) return await exportJson(account, data);
    if (!backend) throw new Error("采集服务未初始化");
    progress("上报中…");
    const result = await options.upload(backend, account, data, progress);
    logMain("info", options.label + "采集导入成功", { accountId, ...result }, "collection");
    return result;
  };
  trpcIpc.handle(`${options.platform}:collection-accounts:open-reports`, () => openCollectionReports());
  trpcIpc.handle(`${options.platform}:collection:run`, (_event, id: unknown) => run(id, true));

  if (options.exportJson) {
    trpcIpc.handle(`${options.platform}:collection:export-json`, (_event, id: unknown) => run(id, true, options.exportJson));
  }

  const stopKeepAlive = scheduleCollectionKeepAlive({
    list, status: accounts.status, resolve: options.resolve, probe: options.keepAlive,
    async recheck(id, current) {
      const session = await verifiedCollectionSession(id, options.resolve(id), options, accounts, false, current);
      await session.api.dispose();
    },
    busy: id => running.has(id), success: id => {
      invalidateLoginCheck(options.resolve(id).credentialStatePath);
      accounts.rememberLogin(id);
      logMain("info", options.label + "采集账号保活成功", { accountId: id }, "collection");
    },
    failure: accountId => logMain("warn", options.label + "采集保活失败，请检查网络及登录状态", { accountId }, "collection"),
  });
  const timers = syncCollectionTimers(list, (id, due) => run(id, false, undefined, due));
  const refresh = () => {
    try {
      timers.sync();
    } catch (error) {
      logMain("error", options.label + "采集定时任务加载失败", { message: String(error) }, "collection");
    }
  };
  const unsubscribe = subscribeIpcEvent(`${options.platform}:collection-accounts:changed`, refresh);
  refresh();
  return () => {
    stopped = true;
    unsubscribe();
    stopKeepAlive();
    timers.stop();
  };
}
