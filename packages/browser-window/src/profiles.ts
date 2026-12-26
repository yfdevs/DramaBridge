import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { chromium, BrowserContext, Page, Request } from "playwright";
import { labelLoginTab } from "./account-title.js";
import { restoreAccountCredentials, saveAccountCredentials } from "./credentials.js";

export type AccountLogin = {
  accountKey: string;
  title: string;
  url: string;
  userDataDir: string;
  credentialStatePath?: string;
  browser?: Pick<NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>,
    "executablePath" | "channel" | "proxy" | "args" | "ignoreDefaultArgs" | "extraHTTPHeaders" |
    "locale" | "slowMo" | "timezoneId" | "viewport"> & { fallbackChannel?: string };
  onWarning?: (message: string) => void;
  onCheckpoint?: () => void;
  observeLogin?: (page: Page) => () => void;
};

type Profile = {
  context: BrowserContext;
  loginOnly: boolean;
  headless: boolean;
  login?: {
    page: Page;
    accountKey: string;
    popups: Set<Page>;
    rename: (title: string) => void;
    save: () => Promise<void>;
    dispose: () => void;
  };
};
type Launch = () => Promise<BrowserContext>;
const profiles = new Map<string, Profile>();
export function profileBrowser(directory: string) {
  const profile = profiles.get(profileKey(directory));
  return profile && { context: profile.context, headless: profile.headless, loginAccountKey: profile.login?.accountKey };
}
const pending = new Map<string, Promise<unknown>>();
const openingLogins = new Set<string>();

function profileKey(directory: string) {
  const absolute = path.resolve(directory);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

/** Only the main process examines these pages. Never navigate an instance to check its status. */
export function accountBrowserPages(directory: string, accountKey: string) {
  const profile = profiles.get(profileKey(directory));
  if (!profile) return undefined;
  const { login } = profile;
  if (login && login.accountKey !== accountKey) return [];
  const pages = login ? [...login.popups, login.page] : profile.context.pages();
  return pages.filter(page => !page.isClosed() && page.url() !== "about:blank");
}

export function renameAccountLogin(accountKey: string, title: string) {
  for (const { login } of profiles.values()) {
    if (login?.accountKey === accountKey) login.rename(title);
  }
}

// Serialize just the launch/transfer of a single profile. Different accounts
// can sign in concurrently, even if one platform takes a long time to load.
async function withProfile<T>(key: string, operation: () => Promise<T>) {
  const previous = pending.get(key);
  const next = (previous ?? Promise.resolve()).catch(() => undefined).then(operation);
  pending.set(key, next);
  try { return await next; }
  finally {
    if (pending.get(key) === next) {
      pending.delete(key);
      openingLogins.delete(key);
    }
  }
}

async function withDeadline<T>(operation: Promise<T>, timeoutMs: number) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("等待采集登录窗口保存和关闭超时")), timeoutMs);
        timeout.unref();
      }),
    ]);
  } finally { clearTimeout(timeout); }
}

async function startProfile(
  key: string, launch: Launch, loginOnly: boolean, headless: boolean,
  stateFile?: string, onWarning?: (message: string) => void,
) {
  const newProfile = Boolean(stateFile) && !existsSync(path.join(key, "Default"));
  const context = await launch();
  const profile: Profile = { context, loginOnly, headless };
  profiles.set(key, profile);
  context.once("close", () => {
    profile.login?.dispose();
    if (profiles.get(key) === profile) profiles.delete(key);
  });
  try {
    if (stateFile) await restoreAccountCredentials(context, stateFile, onWarning, newProfile);
    return profile;
  } catch (error) {
    await context.close().catch(() => undefined);
    throw error;
  }
}

async function releaseLogin(profile: Profile) {
  const login = profile.login;
  login?.dispose();
  try {
    if (login && !login.page.isClosed()) await withDeadline(login.save(), 3_000);
  } finally {
    if (profile.loginOnly) await profile.context.close();
    else if (login && !login.page.isClosed()) await login.page.close();
  }
}

// Read only an existing profile, under the same lock as login and task launches.
export function recoverProfileLogin(directory: string, file: string, launch: Launch) {
  const key = profileKey(directory);
  return withProfile(key, async () => {
    if (profiles.has(key) || !existsSync(path.join(key, "Default"))) return false;
    const context = await launch();
    try {
      if (!(await context.cookies()).length) return false;
      await saveAccountCredentials(context, file);
      return true;
    } finally {
      await context.close();
    }
  });
}

// Hold the profile lock through the entire background check. Never transfer
// or navigate a window that belongs to another task.
export function inspectProfile<T>(directory: string, file: string, launch: Launch,
  inspect: (context: BrowserContext) => Promise<T>) {
  const key = profileKey(directory);
  return withProfile(key, async () => {
    if (profiles.has(key)) throw new Error("账号浏览器状态已变化，请重试");
    const fresh = !existsSync(path.join(key, "Default"));
    const context = await launch();
    try {
      await restoreAccountCredentials(context, file, undefined, fresh);
      return await inspect(context);
    } finally {
      await context.close();
    }
  });
}

export function openInstanceProfile(
  directory: string, headless: boolean, stateFile: string | undefined, launch: Launch,
  onWarning?: (message: string) => void,
  reuseLogin = false,
) {
  if (!directory) return launch();
  const key = profileKey(directory);
  return withProfile(key, async () => {
    const existing = profiles.get(key);
    if (existing) {
      if (!existing.loginOnly) throw new Error("此账号的浏览器已在运行");
      if (reuseLogin && !headless && !existing.headless) {
        existing.loginOnly = false;
        return existing.context;
      }
      // Only the interactive window can yield its profile. The instance needs
      // its own launch options and an untouched first tab for the task worker.
      await releaseLogin(existing);
    }
    return (await startProfile(key, launch, false, headless, stateFile, onWarning)).context;
  });
}

/** Return the browser to an open login window after the last task releases it. */
export function releasePlatformBrowserContext(directory: string, context: BrowserContext) {
  const key = profileKey(directory);
  return withProfile(key, async () => {
    const profile = profiles.get(key);
    if (profile?.context === context && profile.login && !profile.login.page.isClosed()) {
      profile.loginOnly = true;
      return;
    }
    await context.close();
  });
}

function watchLogin(profile: Profile, page: Page, login: AccountLogin) {
  const { context } = profile;
  const save = async () => {
    if (login.credentialStatePath) {
      await saveAccountCredentials(context, login.credentialStatePath, login.onWarning);
    }
  };
  let saving = false;
  let disposed = false;
  const checkpoint = () => {
    if (disposed || saving || page.isClosed()) return;
    saving = true;
    void save().then(() => {
      if (!disposed) login.onCheckpoint?.();
    }).catch(() => {
      if (!page.isClosed()) login.onWarning?.("无法保存登录信息，请检查运行数据目录权限");
    }).finally(() => { saving = false; });
  };
  // An in-page QR or password login can set cookies without loading a new
  // document. Checkpoint shortly after the request and on popup completion.
  let delayed: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (disposed || !login.credentialStatePath || delayed) return;
    delayed = setTimeout(() => { delayed = undefined; checkpoint(); }, 180);
    delayed.unref();
  };
  const afterRequest = (request: Request) => {
    if (["fetch", "xhr", "document"].includes(request.resourceType())) schedule();
  };
  const timer = login.credentialStatePath ? setInterval(checkpoint, 3_000) : undefined;
  timer?.unref();
  let currentTitle = login.title;
  const popups = new Set<Page>();
  const label = (target: Page) => {
    void labelLoginTab(target, currentTitle).catch(() => {
      if (!target.isClosed()) login.onWarning?.("无法更新登录标签页名称");
    });
  };
  const rename = (title: string) => {
    if (currentTitle === title) return;
    currentTitle = title;
    label(page);
    popups.forEach(label);
  };
  const popup = (child: Page) => {
    popups.add(child);
    child.on("domcontentloaded", schedule);
    child.on("requestfinished", afterRequest);
    child.once("close", () => { popups.delete(child); schedule(); });
    label(child);
  };
  const stopObserving = login.observeLogin?.(page);
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopObserving?.();
    clearInterval(timer);
    clearTimeout(delayed);
    login.onCheckpoint?.();
    page.off("close", dispose);
    for (const child of popups) {
      child.off("domcontentloaded", schedule);
      child.off("requestfinished", afterRequest);
    }
    page.off("popup", popup);
    page.off("domcontentloaded", checkpoint);
    page.off("requestfinished", afterRequest);
    page.off("framenavigated", schedule);
    if (profile.login?.page === page) profile.login = undefined;
  };
  profile.login = { page, accountKey: login.accountKey, popups, rename, save, dispose };
  page.on("popup", popup);
  page.on("domcontentloaded", checkpoint);
  page.on("requestfinished", afterRequest);
  page.on("framenavigated", schedule);
  page.once("close", dispose);
}

export function openLoginProfile(login: AccountLogin, launch: Launch) {
  const key = profileKey(login.userDataDir);
  openingLogins.add(key);
  return withProfile(key, async () => {
    let profile = profiles.get(key);
    if (profile?.headless) throw new Error("该账号正在后台运行，请先停止该账号的实例再登录");
    if (profile?.login && !profile.login.page.isClosed()) {
      if (profile.login.accountKey !== login.accountKey) throw new Error("该浏览器正在登录其他账号，请先关闭登录标签页");
      profile.login.rename(login.title);
      await profile.login.page.bringToFront();
      return;
    }
    const created = !profile;
    if (!profile) {
      await mkdir(login.userDataDir, { recursive: true });
      profile = await startProfile(key, launch, true, false, login.credentialStatePath, login.onWarning);
    }
    // Never navigate an instance's task page, even if it currently looks blank.
    const { context } = profile;
    let page: Page | undefined;
    try {
      const blank = profile.loginOnly && context.pages().find(item => item.url() === "about:blank");
      page = blank || await context.newPage();
      await labelLoginTab(page, login.title);
      watchLogin(profile, page, login);
      await page.bringToFront();
      await page.goto(login.url, { waitUntil: "commit", timeout: 30_000 });
      const owned = profile;
      return () => withProfile(key, async () => {
        if (profiles.get(key) === owned && owned.login?.page === page) await releaseLogin(owned);
      });
    } catch (error) {
      profile.login?.dispose();
      await page?.close().catch(() => undefined);
      if (created) await context.close().catch(() => undefined);
      throw error;
    }
  });
}

export async function closeAccountLogins() {
  const keys = new Set(openingLogins);
  for (const [key, profile] of profiles) {
    if (profile.loginOnly || profile.login) keys.add(key);
  }
  // Leave most of the app's 15-second shutdown budget for the task workers.
  const results = await withDeadline(Promise.allSettled([...keys].map(key => withProfile(key, async () => {
    const profile = profiles.get(key);
    if (profile?.loginOnly || profile?.login) await releaseLogin(profile);
  }))), 5_000);
  if (results.some(result => result.status === "rejected")) throw new Error("部分采集登录窗口保存或关闭失败");
}
