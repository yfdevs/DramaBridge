import { collectionAccountServices } from "./collection-accounts";
import { scheduleCollectionKeepAlive, type SessionProbe } from "./collection-keep-alive";
import { syncCollectionTimers } from "./collection-schedule";
import { subscribeIpcEvent } from "../../ipc/registry";
import { ScheduledLoginSkipped, verifiedCollectionSession, type CollectionTarget } from "./collection-session";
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
import { collectionAccountHint, collectionErrorMessage, createCollectionTrace, type CollectionTrace } from "./collection-trace";

export type { CollectionTarget };

type Collector<T> = {
  platform: "iqiyi-drama" | "kuaishou-drama" | "baidu-drama" | "taobao-drama" | "pinduoduo-drama" | "tencent-huolong-drama" | "weibo-drama" | "qq-drama" | "douyin-drama";
  label: string;
  origin: string;
  resolve: (id: string) => CollectionTarget;
  keepAlive: SessionProbe;
  waitForWorkspace?: boolean;
  loginExpired?: (error: unknown) => boolean;
  download: (api: APIRequestContext, account: CollectionAccount, tab: Page | undefined, trace: CollectionTrace) => Promise<T>;
  exportJson?: (account: CollectionAccount, data: T) => Promise<object | null>;
  upload: (backend: ReturnType<CollectionBackend["forRun"]>, account: CollectionAccount, data: T) => Promise<object>;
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
    const trigger = exportJson ? "导出" : interactive ? "手动" : "定时";
    if (running.has(accountId)) {
      logMain("warn", options.label + "采集已在运行，跳过重复请求", {
        accountHint: collectionAccountHint(accountId), trigger,
      }, "collection");
      throw new Error("该账号正在采集，请稍后再试");
    }
    const trace = createCollectionTrace(options.label, accountId, trigger, label => accounts.setProgress(accountId, label), logMain);
    running.add(accountId);
    try {
      trace.progress("排队中…");
      return await enqueue(async () => {
        const latest = list().find(row => row.accountId === accountId);
        if (stopped || !latest || (due && !due(latest))) {
          if (interactive) throw new Error("采集已取消或账号已变更");
          trace.note("已跳过，服务已停止或账号计划已变更");
          return;
        }
        const result = await execute(latest, interactive, trace, exportJson);
        if (!exportJson) accounts.recordResult({ accountId, outcome: "success", runId: trace.runId, stage: trace.stage });
        return result;
      });
    } catch (error) {
      trace.fail(error);
      if (!exportJson) {
        const message = collectionErrorMessage(error);
        accounts.recordResult({ accountId, outcome: error instanceof ScheduledLoginSkipped ? "skipped" : "failed",
          runId: trace.runId, stage: trace.stage, message });
      }
      throw error;
    } finally {
      running.delete(accountId);
      trace.dispose();
    }
  };

  const execute = async (account: CollectionAccount, interactive: boolean, trace: CollectionTrace,
    exportJson?: Collector<T>["exportJson"]) => {
    const { accountId } = account;
    const { progress } = trace;
    progress("检查登录");
    const target = options.resolve(accountId);
    const current = () => !stopped && list().some(row => row.accountId === accountId)
      && options.resolve(accountId).credentialStatePath === target.credentialStatePath;
    let backend: CollectionBackend | undefined;
    if (!exportJson) {
      const { collectionBaseUrl, collectionUsername, collectionPassword } = readGlobalAppConfig();
      backend = CollectionBackend.shared(collectionBaseUrl, collectionUsername, collectionPassword, saveCollectionReport);
    }
    const { api, tab } = await verifiedCollectionSession(accountId, target, options, accounts, interactive, current, trace);
    let data: T;
    try {
      invalidateLoginCheck(target.credentialStatePath, tab);
      accounts.rememberLogin(accountId);
      trace.note("平台登录校验通过");
      if (backend) {
        progress("连接采集服务");
        await backend.login();
        trace.note("上报服务登录就绪");
      }
      if (!current()) throw new Error("采集已取消或账号已变更");
      progress("准备读取数据");
      data = await options.download(api, account, tab, trace);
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
    if (exportJson) {
      progress("导出中…");
      const result = await exportJson(account, data);
      trace.note(result ? "导出成功" : "导出已取消");
      return result;
    }
    if (!backend) throw new Error("采集服务未初始化");
    progress("准备上报");
    const result = await options.upload(backend.forRun(trace), account, data);
    trace.note("导入成功", result);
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
      logMain("info", options.label + "采集账号保活成功", { accountHint: collectionAccountHint(id) }, "collection");
    },
    failure: accountId => logMain("warn", options.label + "采集保活失败，请检查网络及登录状态", {
      accountHint: collectionAccountHint(accountId),
    }, "collection"),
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
