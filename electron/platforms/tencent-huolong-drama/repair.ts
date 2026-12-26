import { profileBrowser } from "../../../packages/browser-window/src";
import { fetchRepairTasks, type RepairTask } from "../../../packages/tencent-huolong-drama-automation/src/automation/repair";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { createValidatedStore } from "../../core/config-store";
import { trpcIpc } from "../../ipc";
import { validAccountProfileId } from "../shared/account-profiles";

type Snapshot = { accountId: string; updatedAt: string; tasks: RepairTask[] };

export function registerHuolongRepair(list: () => CollectionAccount[],
  resolve: (id: string) => { userDataDir: string; credentialStatePath: string }) {
  const store = createValidatedStore<{ snapshots: Snapshot[] }>({
    name: "tencent-huolong-drama-repair", defaults: { snapshots: [] },
  });
  const running = new Map<string, { done: number; total: number | null }>();
  function accountId(id: unknown) {
    if (typeof id !== "string" || !validAccountProfileId(id) || !list().some(a => a.accountId === id)) {
      throw new Error("请先添加火龙账号");
    }
    return id;
  }
  trpcIpc.handle("tencent-huolong-drama:repair:list", (_, id: unknown) => {
    const key = accountId(id);
    return store.get("snapshots").find(s => s.accountId === key) ?? { accountId: key, updatedAt: "", tasks: [] };
  });
  trpcIpc.handle("tencent-huolong-drama:repair:progress", (_, id: unknown) => running.get(accountId(id)) ?? null);
  trpcIpc.handle("tencent-huolong-drama:repair:start", async (_, id: unknown) => {
    const key = accountId(id);
    if (running.has(key)) throw new Error("该账号正在获取改剧任务");
    running.set(key, { done: 0, total: null });
    try {
      const paths = resolve(key);
      const live = profileBrowser(paths.userDataDir);
      const state = live ? { cookies: await live.context.cookies(), origins: [] } : paths.credentialStatePath;
      const tasks = await fetchRepairTasks(state, (done, total) => running.set(key, { done, total }));
      const snapshot = { accountId: accountId(key), updatedAt: new Date().toISOString(), tasks };
      store.set("snapshots", [...store.get("snapshots").filter(s => s.accountId !== key), snapshot]);
      return snapshot;
    } finally {
      running.delete(key);
    }
  });
}
