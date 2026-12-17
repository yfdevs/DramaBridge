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

// A number of platforms first open a protected workspace, even for visitors.
// For those pages the entry URL alone is never evidence of a successful login.
const workspaces: Record<PlatformId, RegExp> = {
  "wechat-drama": /^\/(?:platform|micro\/content)\//,
  "wechat-miniprogram-drama": /^\/(?:wxamp\/|cgi-bin\/home)/,
  "meituan-drama": /^\/new\//,
  "taobao-drama": /^\/page\//,
  "kuaishou-drama": /^\/page\//,
  "weibo-drama": /^\/content\//,
  "qq-drama": /^\/cpplatform#\/drama\//,
  "tencent-huolong-drama": /^\/kairos\//,
  "iqiyi-drama": /^\/(?:comicPlay|miniPlay)\//,
  "baidu-drama": /^\/builder\/rc\//,
  "douyin-drama": /^\/page\//,
  "tiktok-drama": /^\/series\//,
  "pinduoduo-drama": /^\/(?:home|mms)\//,
  "youtube-drama": /^\/channel\/[^/]+/,
};

async function pageState(platform: PlatformId, page: Page, targetUrl?: string): Promise<CollectionLoginState> {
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
  const signals = await readLoginSignals(page, qr);
  if (page.url() !== address || signals.error) return "unknown";
  if (signals.verification) return "verification-required";
  if (signals.login) return "login-required";
  if (!signals.ready) return "unknown";
  if (platform === "youtube-drama" && targetUrl && url.pathname.split("/")[2] !== new URL(targetUrl).pathname.split("/")[2]) {
    return "unknown";
  }
  // A single-page login may render the account menu before replacing its URL.
  if (signals.authenticated) return "logged-in";
  if (/\/(?:login|loginpage|signin|register)(?:[/.#]|$)/i.test(route) || url.searchParams.get("showLogin") === "1") {
    return "login-required";
  }
  if (workspaces[platform].test(route) && (signals.workspace || route !== entry.pathname + entry.hash)) return "logged-in";
  if (platform === "baidu-drama" || platform === "tencent-huolong-drama" || platform === "wechat-miniprogram-drama") {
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
  platform: PlatformId, accountId: string, resolveLogin: ResolveLogin, previous?: CollectionLoginState,
): Promise<CollectionLoginStatus> {
  let active = false;
  try {
    if (!validAccountProfileId(accountId)) return { accountId, active, state: "unknown" };
    const target = await resolveLogin(accountId, "status");
    const pages = accountBrowserPages(target.userDataDir, collectionAccountKey(platform, accountId));
    active = pages !== undefined;
    if (pages) {
      // Prefer a sign-in challenge, including a separate authorization popup,
      // over a stale workspace still open in the same browser.
      let state: CollectionLoginState = "unknown";
      for (const page of pages) {
        const observed = await pageState(platform, page, target.url).catch(() => "unknown" as const);
        if (observed === "verification-required" || observed === "login-required") {
          return { accountId, active, state: observed };
        }
        if (observed === "logged-in") state = observed;
      }
      return { accountId, active, state };
    }
    const local = await present(path.join(target.userDataDir, "Default")) ||
      (target.credentialStatePath && await present(target.credentialStatePath));
    if (!local) return { accountId, active, state: "not-logged-in" };
    return { accountId, active, state: previous === "logged-in" ? "last-logged-in" : previous ?? "unknown" };
  } catch {
    return { accountId, active, state: "unknown" };
  }
}
