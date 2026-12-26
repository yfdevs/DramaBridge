import { checkBaiduLogin } from "../../../packages/baidu-drama-automation/src/automation/collection";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { accountBrowserPages, readLoginSignals } from "../../../packages/browser-window/src";
import { loginQrCodeSelector as channelsQr } from "../../../packages/wechat-drama-automation/src/automation/constants";
import { loginQrCodeSelector as miniProgramQr } from "../../../packages/wechat-miniprogram-drama-automation/src/automation/constants";
import type { CollectionLoginState, CollectionLoginStatus } from "../../../src/platforms/shared/collection-accounts";
import type { PlatformId } from "../registry";
import { validAccountProfileId } from "./account-profiles";
import { collectionAccountKey, loginPages, type ResolveLogin } from "./collection-login";
import { qqVerificationState } from "../qq-drama/login-diagnostics";
import { qqDramaAuthCookieState, qqDramaAuthCookiesReady, qqDramaLoginStateFromUrl } from "../../../packages/qq-drama-automation/src/automation/browser-session";

// A number of platforms first open a protected workspace, even for visitors.
// For those pages the entry URL alone is never evidence of a successful login.
const workspaces: Record<PlatformId, RegExp> = {
  "wechat-drama": /^\/(?:platform|micro\/content)\//,
  "wechat-miniprogram-drama": /^\/(?:wxamp\/|cgi-bin\/home)/,
  "meituan-drama": /^\/new\//,
  "taobao-drama": /^\/page\//,
  "kuaishou-drama": /^\/page\//,
  "weibo-drama": /^\/content\//,
  "qq-drama": /^\/cpplatform\/?#\/(?:dashboard|drama|data-center)(?:[/?]|$)/,
  "tencent-huolong-drama": /^\/kairos\//,
  "iqiyi-drama": /^\/(?:(?:manage\/)?(?:comicPlay|miniPlay)\/|stat$)/,
  "baidu-drama": /^\/builder\/rc\//,
  "douyin-drama": /^\/page\//,
  "tiktok-drama": /^\/series\//,
  "pinduoduo-drama": /^\/(?:home|mms)\//,
  "youtube-drama": /^\/channel\/[^/]+/,
};

type Probe = { key: string; until: number; value: ReturnType<typeof checkBaiduLogin> };
// Only bridge a short redirect/render gap on the same authenticated page.
const recentLogins = new WeakMap<Page, { origin: string; until: number }>();
const liveChecks = new WeakMap<Page, Probe>();
const savedChecks = new Map<string, Probe>();

export function invalidateLoginCheck(file: string, page?: Page) {
  savedChecks.delete(file);
  if (page) liveChecks.delete(page);
}

async function baiduPageState(page: Page, key: string) {
  const cached = liveChecks.get(page);
  if (cached?.key === key && cached.until > Date.now()) return cached.value;
  const probe = { key, until: Date.now() + 20_000, value: checkBaiduLogin(page.context().request, page) };
  liveChecks.set(page, probe);
  const state = await probe.value;
  if (state !== "logged-in") probe.until = Date.now() + 5_000;
  return state;
}

async function savedBaiduState(file: string) {
  const snapshot = await stat(file).catch(() => undefined);
  if (!snapshot) return "unknown";
  const key = String(snapshot.mtimeMs);
  const cached = savedChecks.get(file);
  if (cached?.key === key && cached.until > Date.now()) return cached.value;
  const value = (async () => {
    const { request } = await import("playwright");
    const api = await request.newContext({ storageState: file });
    try {
      if (!(await api.storageState()).cookies.length) return "unknown" as const;
      return await checkBaiduLogin(api);
    } finally {
      await api.dispose();
    }
  })().catch(() => "unknown" as const);
  if (savedChecks.size >= 500) savedChecks.clear();
  savedChecks.set(file, { key, until: Date.now() + 300_000, value });
  return value;
}

export async function pageState(platform: PlatformId, page: Page, targetUrl?: string): Promise<CollectionLoginState | "confirmed"> {
  const address = page.url();
  const url = new URL(address);
  const entry = new URL(loginPages[platform]);
  const route = url.pathname + url.hash.split("?")[0];
  if (url.protocol !== "https:") return "unknown";
  if (/^(?:aq|sec)\.taobao\.com$/.test(url.hostname) || /\/(?:challenge|captcha|verify)(?:\/|$)/i.test(route)) {
    return "verification-required";
  }
  if (/^(?:login|passport)\./.test(url.hostname) || url.hostname === "accounts.google.com") return "login-required";
  if (url.origin !== entry.origin && !(platform === "taobao-drama" && url.hostname === "creator.tiancheng.taobao.com")) {
    return "unknown";
  }
  const qr = platform === "wechat-drama" ? channelsQr : platform === "wechat-miniprogram-drama" ? miniProgramQr : undefined;
  if (platform === "qq-drama") {
    const verification = await qqVerificationState(page);
    if (verification) return verification;
  }
  const signals = await readLoginSignals(page, qr);
  if (page.url() !== address || signals.error) return "unknown";
  if (signals.verification) return "verification-required";
  if (platform === "baidu-drama" && signals.ready && (!signals.login || signals.accountSwitcher)) {
    const confirmed = await baiduPageState(page, address + ":" + signals.accountSwitcher + ":" + signals.workspace);
    if (page.url() !== address) return "unknown";
    if (confirmed === "logged-in") return "confirmed";
    if (confirmed === "login-required") return confirmed;
    if (signals.accountSwitcher) return "logged-in";
  }
  if (signals.login) return "login-required";
  if (platform === "qq-drama" && qqDramaLoginStateFromUrl(address) === "login-required") return "login-required";
  if (!signals.ready) return "unknown";
  if (platform === "qq-drama") {
    // The initial add page can render before QQ redirects an anonymous visitor.
    const auth = await qqDramaAuthCookieState(page.context());
    if (page.url() !== address) return "unknown";
    if (!qqDramaAuthCookiesReady(auth)) return "login-required";
  }
  if (platform === "youtube-drama" && targetUrl && url.pathname.split("/")[2] !== new URL(targetUrl).pathname.split("/")[2]) {
    return "unknown";
  }
  // A single-page login may render the account menu before replacing its URL.
  if (signals.authenticated) return "logged-in";
  if (/\/(?:login|loginpage|signin|register)(?:[/.#]|$)/i.test(route) || url.searchParams.get("showLogin") === "1") {
    return "login-required";
  }
  if (platform === "pinduoduo-drama" && !signals.workspace) return "unknown";
  if (workspaces[platform].test(route) && (signals.workspace || route !== entry.pathname + entry.hash)) return "logged-in";
  if (platform === "tencent-huolong-drama" || platform === "wechat-miniprogram-drama") {
    if (url.pathname === entry.pathname) return "login-required";
  }
  return "unknown";
}

async function present(file: string) {
  return stat(file).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

export async function collectionLoginStatus(
  platform: PlatformId, accountId: string, resolveLogin: ResolveLogin, previous?: CollectionLoginState, apiConfirmedUntil = 0,
): Promise<CollectionLoginStatus> {
  let active = false;
  try {
    if (!validAccountProfileId(accountId)) return { accountId, active, state: "unknown" };
    const target = await resolveLogin(accountId, "status");
    const pages = accountBrowserPages(target.userDataDir, collectionAccountKey(platform, accountId));
    active = pages !== undefined;
    if (pages) {
      // A provider's popup may remain on the sign-in URL after the workspace has
      // authenticated. Only an actual API success can outweigh that stale URL.
      let state: CollectionLoginState = "unknown";
      let verified = false;
      for (const page of pages) {
        const observed = await pageState(platform, page, target.url).catch(() => "unknown" as const);
        const url = new URL(page.url());
        const origin = url.origin;
        const wrongChannel = platform === "youtube-drama" && target.url &&
          url.pathname.split("/")[2] !== new URL(target.url).pathname.split("/")[2];
        if (observed === "logged-in" || observed === "confirmed") {
          recentLogins.set(page, { origin, until: Date.now() + 30_000 });
        } else if (observed === "unknown" && previous === "logged-in" && !wrongChannel) {
          const recent = recentLogins.get(page);
          const samePage = recent?.origin === origin && recent.until > Date.now();
          const verifiedSession = apiConfirmedUntil > Date.now() && origin === new URL(loginPages[platform]).origin;
          if (!samePage) recentLogins.delete(page);
          if (state === "unknown" && (samePage || verifiedSession)) state = "logged-in";
        } else {
          recentLogins.delete(page);
        }
        if (observed === "verification-required" || observed === "rate-limited") return { accountId, active, state: observed };
        if (observed === "confirmed") verified = true;
        if (observed === "login-required" || (observed === "logged-in" && state === "unknown")) state = observed;
      }
      return { accountId, active, state: verified ? "logged-in" : state };
    }
    if (platform === "baidu-drama" && target.credentialStatePath && previous !== "verification-required") {
      const confirmed = await savedBaiduState(target.credentialStatePath);
      if (confirmed !== "unknown") return { accountId, active, state: confirmed };
    }
    const local = await present(path.join(target.userDataDir, "Default")) ||
      (target.credentialStatePath && await present(target.credentialStatePath));
    if (!local) return { accountId, active, state: "not-logged-in" };
    return { accountId, active, state: previous === "logged-in" ? "last-logged-in" : previous ?? "unknown" };
  } catch {
    return { accountId, active, state: "unknown" };
  }
}
