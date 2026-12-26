import cron from "node-cron";
import type { APIRequestContext, BrowserContext, Cookie, Page } from "playwright";
import { profileBrowser, refreshSavedCookies } from "../../../packages/browser-window/src";
import type { CollectionAccount, CollectionLoginStatus } from "../../../src/platforms/shared/collection-accounts";
import { validAccountProfileId } from "./account-profiles";

type Target = { userDataDir: string; credentialStatePath: string };
export type SessionProbe = (api: APIRequestContext, tab?: Page) => Promise<void | Cookie[]>;

type Options = {
  list: () => CollectionAccount[];
  status: (id: string) => Promise<CollectionLoginStatus[]>;
  resolve: (id: string) => Target;
  busy: (id: string) => boolean;
  probe: SessionProbe;
  recheck?: (id: string, current: () => boolean) => Promise<void>;
  success: (id: string) => void;
  failure: (id?: string) => void;
};

async function refresh(target: Target, probe: SessionProbe, current: () => boolean) {
  const live = profileBrowser(target.userDataDir)?.context;
  const valid = () => current() && profileBrowser(target.userDataDir)?.context === live;
  let checked = false;
  async function check(storageState: Awaited<ReturnType<BrowserContext["storageState"]>>) {
    checked = true;
    const { request } = await import("playwright");
    const api = await request.newContext({ storageState, timeout: 30_000 });
    try {
      return (await probe(api)) ?? (await api.storageState()).cookies;
    } finally {
      await api.dispose();
    }
  }
  if (!live) {
    const saved = await refreshSavedCookies(target.credentialStatePath, check, valid);
    // A completed probe whose write was discarded lost a race to a newer login.
    if (!saved && checked) return undefined;
    return saved;
  }

  // Never navigate the user's tabs or apply cookies from a failed request.
  const before = await live.cookies();
  if (!before.length) return false;
  const after = await check({ cookies: before, origins: [] });
  if (!after.length || !valid() || JSON.stringify(await live.cookies()) !== JSON.stringify(before)) return undefined;
  const original = new Set(before.map(cookie => JSON.stringify(cookie)));
  const changed = after.filter(cookie => !original.has(JSON.stringify(cookie)));
  if (changed.length) await live.addCookies(changed);
  return true;
}

export async function keepCollectionSessions(options: Options, stopped: () => boolean) {
  const { list, status, resolve, busy, probe, success, failure } = options;
  for (const { accountId: id } of list()) {
    if (stopped()) return;
    if (busy(id) || !validAccountProfileId(id)) continue;
    try {
      const [login] = await status(id);
      if (!login || ["not-logged-in", "verification-required"].includes(login.state)) continue;
      if (login.active && login.state !== "logged-in") continue;
      const target = resolve(id);
      const current = () => !stopped() && !busy(id) && list().some(row => row.accountId === id)
        && resolve(id).credentialStatePath === target.credentialStatePath;
      if (!current()) continue;
      const refreshed = await refresh(target, probe, current).catch(error => {
        if (!options.recheck) throw error;
        return false;
      });
      if (refreshed === undefined || !current()) continue;
      if (refreshed) success(id);
      else if (options.recheck && current()) {
        await options.recheck(id, current);
        if (current()) success(id);
      }
    } catch {
      // Error bodies and signed request URLs can contain session data.
      if (!stopped()) failure(id);
    }
  }
}

export function scheduleCollectionKeepAlive(options: Options) {
  let stopped = false;
  // Offset from the hour so midnight collections get priority.
  const task = cron.schedule("17 */2 * * *", async () => {
    await keepCollectionSessions(options, () => stopped).catch(() => options.failure());
  }, { noOverlap: true });
  return () => { stopped = true; void task.destroy(); };
}
