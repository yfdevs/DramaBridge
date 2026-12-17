import { useEffect, useRef, useState } from "react";
import { toast } from "@/components/ui/notifications";
import type { PlatformId } from "@/config/navigation";
import {
  collectionAccounts, type CollectionAccount, type CollectionLoginState,
} from "@/platforms/shared/collection-accounts";

export function useCollectionLoginStates(platform: PlatformId, accounts?: CollectionAccount[]) {
  const [states, setStates] = useState(new Map<string, CollectionLoginState>());
  const [refresh, setRefresh] = useState(0);
  const pending = useRef(new Map<string, "opened" | "verification">());

  useEffect(() => {
    if (!accounts?.length) {
      pending.current.clear();
      setStates(new Map());
      return;
    }
    let disposed = false;
    let checking = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      if (disposed || checking) return;
      clearTimeout(timer);
      checking = true;
      let delay = 10_000;
      try {
        const statuses = await collectionAccounts.status(platform);
        if (disposed) return;
        const next = new Map(statuses.map(({ accountId, state }) => [accountId, state]));
        if (statuses.some(item => item.active)) delay = 2_500;
        for (const [id, step] of pending.current) {
          const state = next.get(id);
          if (state === "logged-in" || (state === "verification-required" && step === "opened")) {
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
        if (!disposed) setStates(new Map(accounts.map(account => [account.accountId, "unknown" as const])));
      } finally {
        checking = false;
        if (!disposed) timer = setTimeout(check, delay);
      }
    };
    void check();
    window.addEventListener("focus", check);
    return () => {
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener("focus", check);
    };
  }, [platform, accounts, refresh]);

  return {
    states,
    opened: (id: string) => {
      pending.current.set(id, "opened");
      setRefresh(n => n + 1);
    },
  };
}
