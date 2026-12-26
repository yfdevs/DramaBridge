import { useEffect, useRef, useState } from "react";
import { toast } from "@/components/ui/notifications";
import type { PlatformId } from "@/config/navigation";
import {
  collectionAccounts, type CollectionAccount, type CollectionLoginState,
} from "@/platforms/shared/collection-accounts";

export function useCollectionLoginStates(platform: PlatformId, accounts?: CollectionAccount[]) {
  const [states, setStates] = useState(new Map<string, CollectionLoginState>());
  const [progress, setProgress] = useState(new Map<string, string>());
  const [refresh, setRefresh] = useState(0);
  const pending = useRef(new Map<string, "opened" | "verification">());

  useEffect(() => {
    if (!accounts?.length) {
      pending.current.clear();
      setStates(new Map());
      setProgress(new Map());
      return;
    }
    let disposed = false;
    let checking = false;
    let revision = 0;
    let progressRevision = 0;
    const stopProgress = collectionAccounts.onProgress(platform, ({ accountId, progress: label }) => {
      if (disposed || !accounts.some(account => account.accountId === accountId)) return;
      progressRevision++;
      setProgress(previous => {
        const next = new Map(previous);
        if (label) next.set(accountId, label);
        else next.delete(accountId);
        return next;
      });
    });
    const unsubscribe = collectionAccounts.onLoginState(platform, ({ accountId, state }) => {
      if (disposed || !accounts.some(account => account.accountId === accountId)) return;
      revision++;
      setStates(previous => new Map(previous).set(accountId, state));
    });
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      if (disposed || checking) return;
      clearTimeout(timer);
      checking = true;
      const started = revision;
      const progressAtStart = progressRevision;
      let delay = 10_000;
      try {
        const statuses = await collectionAccounts.status(platform);
        if (disposed) return;
        // Restore running tasks on re-entry, without overwriting newer progress events.
        if (progressAtStart === progressRevision) {
          const running = new Map<string, string>();
          for (const item of statuses) if (item.progress) running.set(item.accountId, item.progress);
          setProgress(previous => previous.size === running.size && [...running].every(
            ([id, label]) => previous.get(id) === label,
          ) ? previous : running);
        }
        if (started !== revision) { delay = 500; return; }
        const next = new Map(statuses.map(({ accountId, state }) => [accountId, state]));
        if (statuses.some(item => item.active)) delay = 2_500;
        for (const [id, step] of pending.current) {
          const state = next.get(id);
          if (state === "rate-limited") {
            toast.warning("验证操作过于频繁", { description: "请暂停获取验证码，稍后再试。" });
            pending.current.delete(id);
          } else if (state === "logged-in" || (state === "verification-required" && step === "opened")) {
            const name = accounts.find(account => account.accountId === id)?.accountName ?? id;
            if (state === "logged-in") {
              toast.success(`${name} 已登录`);
              pending.current.delete(id);
            } else {
              toast.warning(`${name} 需要安全验证`, { description: "请在登录窗口中完成安全验证。" });
              pending.current.set(id, "verification");
            }
          } else if (!statuses.some(item => item.accountId === id && item.active)) {
            pending.current.delete(id);
          }
        }
        setStates(previous => previous.size === next.size && statuses.every(
          ({ accountId, state }) => previous.get(accountId) === state,
        ) ? previous : next);
      } catch {
        if (!disposed && started === revision) {
          setStates(new Map(accounts.map(account => [account.accountId, "unknown" as const])));
          delay = 2_500;
        }
      } finally {
        checking = false;
        if (!disposed) timer = setTimeout(check, delay);
      }
    };
    void check();
    window.addEventListener("focus", check);
    return () => {
      disposed = true;
      unsubscribe();
      stopProgress();
      clearTimeout(timer);
      window.removeEventListener("focus", check);
    };
  }, [platform, accounts, refresh]);

  return {
    states,
    progress,
    opened: (id: string) => {
      pending.current.set(id, "opened");
      setRefresh(n => n + 1);
    },
  };
}
