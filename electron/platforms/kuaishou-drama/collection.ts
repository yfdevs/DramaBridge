import { dueForCollection } from "./collection-schedule";
import cron from "node-cron";
import { profileBrowser } from "../../../packages/browser-window/src";
import { collectKuaishou } from "../../../packages/kuaishou-drama-automation/src/automation/collection";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { collectionSchedules } from "../../../src/platforms/shared/collection-schedules";
import { readGlobalAppConfig } from "../../global-app-config";
import { trpcIpc } from "../../ipc";
import { logMain } from "../../main-logger";
import { validAccountProfileId } from "../shared/account-profiles";
import { RpaBackend } from "../shared/rpa-backend";

type Target = { apiBaseUrl: string; userDataDir: string; credentialStatePath: string };

async function collect(account: CollectionAccount, target: Target) {
  const { accountId, accountName } = account;
  const { backendUsername, backendPassword } = readGlobalAppConfig();
  const backend = new RpaBackend({ baseUrl: target.apiBaseUrl, username: backendUsername, password: backendPassword });
  const { request } = await import("playwright");
  const live = profileBrowser(target.userDataDir);
  // Isolate download cookies from any ongoing upload in the same account.
  const api = await request.newContext({
    storageState: live ? { cookies: await live.context.cookies("https://kdj.kuaishou.com"), origins: [] } : target.credentialStatePath,
  }).catch(() => { throw new Error("无法读取快手登录状态，请先登录该采集账号"); });
  const data = await collectKuaishou(api).finally(() => api.dispose());
  const { startDate, endDate, dramas, playbacks } = data;
  try {
    await backend.request("/dramaAiRpa/kuaishou/collection/dramas", { accountId, accountName, dramas });
  } catch (error) {
    throw new Error("短剧列表导入失败，播放量未提交：" + (error instanceof Error ? error.message : String(error)));
  }
  try {
    await backend.request("/dramaAiRpa/kuaishou/collection/playbacks", {
      accountId, accountName, startDate, endDate, playbacks,
    });
  } catch (error) {
    throw new Error("短剧列表已导入，播放量导入失败：" + (error instanceof Error ? error.message : String(error)));
  }
  return {
    startDate, endDate, dramaCount: dramas.length,
    playCount: playbacks.reduce((sum, item) => sum + item.playCount, 0),
  };
}

export function registerKuaishouCollection(list: () => CollectionAccount[], resolve: (id: string) => Target) {
  const running = new Set<string>();
  async function run(id: unknown) {
    const account = list().find(item => item.accountId === id);
    if (!account || !validAccountProfileId(account.accountId)) throw new Error("快手采集账号无效");
    const { accountId } = account;
    if (running.has(accountId)) throw new Error("该账号正在采集，请稍后再试");
    running.add(accountId);
    try {
      const result = await collect(account, resolve(accountId));
      logMain("info", "快手采集导入成功", { accountId, ...result }, "collection");
      return result;
    } catch (error) {
      logMain("error", "快手采集失败", { accountId, message: String(error) }, "collection");
      throw error;
    } finally {
      running.delete(accountId);
    }
  }
  trpcIpc.handle("kuaishou-drama:collection:run", (_event, id: unknown) => run(id));

  // Read current accounts on each tick so edits and deletions take effect without a restart.
  const expressions = new Set(collectionSchedules.map(item => item.cron).filter(item => item !== null));
  const tasks = Array.from(expressions, expression => cron.schedule(expression, async ({ date }) => {
    for (const account of list()) {
      if (!dueForCollection(account, expression, date)) continue;
      await run(account.accountId).catch(() => undefined); // Already logged. Continue with the next account.
    }
  }, { noOverlap: true }));
  return () => tasks.forEach(task => void task.destroy());
}
