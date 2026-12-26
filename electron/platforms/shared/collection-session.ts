import { setTimeout as delay } from "node:timers/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { APIRequestContext, Page } from "playwright";
import {
  accountBrowserPages, inspectAccountProfile, profileBrowser, saveAccountCredentials, type AccountLogin,
} from "../../../packages/browser-window/src";
import type { PlatformId } from "../registry";
import { collectionAccountKey, loginPages } from "./collection-login";
import { invalidateLoginCheck, pageState } from "./collection-login-status";
import type { SessionProbe } from "./collection-keep-alive";
import type { collectionAccountServices } from "./collection-accounts";

type Accounts = NonNullable<ReturnType<typeof collectionAccountServices.get>>;
type SessionOptions = {
  platform: PlatformId;
  origin: string;
  keepAlive: SessionProbe;
  waitForWorkspace?: boolean;
  loginExpired?: (error: unknown) => boolean;
};
export type CollectionTarget = { userDataDir: string; credentialStatePath: string; browser?: AccountLogin["browser"]; url?: string };
type Session = { api: APIRequestContext; tab?: Page };

const rateLimitMessage = "平台提示验证操作过于频繁，本次未采集。请暂停获取验证码，稍后再试";

// Do not export or upload anything until the platform has accepted a read-only request.
export async function verifiedCollectionSession(
  id: string, target: CollectionTarget, options: SessionOptions, accounts: Accounts,
  interactive: boolean, current: () => boolean, progress?: (label: string) => void,
): Promise<Session> {
  const { userDataDir, credentialStatePath } = target;
  const { request } = await import("playwright");
  const key = collectionAccountKey(options.platform, id);
  const assertCurrent = () => {
    if (!current()) throw new Error("采集已取消或账号已变更");
  };
  const liveProfile = () => {
    const live = profileBrowser(userDataDir);
    if (live?.loginAccountKey && live.loginAccountKey !== key) throw Error("该浏览器正在登录其他账号");
    return live;
  };
  async function verify(): Promise<Session> {
    assertCurrent();
    const live = liveProfile();
    const tab = accountBrowserPages(userDataDir, key)?.find(page => page.url().startsWith(options.origin + "/"));
    const storageState = live ? { cookies: await live.context.cookies(), origins: [] } : credentialStatePath;
    const api = await request.newContext({ storageState });
    try {
      const cookies = await options.keepAlive(api, tab);
      assertCurrent();
      if (liveProfile()?.context !== live?.context) throw new Error("登录窗口已变化，请重试");
      if (cookies?.length) {
        const state = await api.storageState();
        const refreshed = await request.newContext({ storageState: { ...state, cookies } });
        await api.dispose();
        return { api: refreshed, tab };
      }
      return { api, tab };
    } catch (error) {
      await api.dispose();
      throw error;
    }
  }

  let reason: "login-required" | "verification-required" | "unknown" = "unknown";
  const [login] = options.waitForWorkspace && liveProfile()?.loginAccountKey === key
    ? await accounts.status(id) : [];
  if (login?.state === "rate-limited") throw new Error(rateLimitMessage);
  try {
    if (login && login.state !== "logged-in") {
      reason = login.state === "verification-required" ? login.state : "login-required";
      throw new Error("请先完成平台登录");
    }
    return await verify();
  } catch (error) {
    assertCurrent();
    const live = liveProfile();
    invalidateLoginCheck(credentialStatePath);
    if (options.loginExpired?.(error)) reason = "login-required";
    if (live) {
      const [status] = await accounts.status(id);
      if (status.state === "rate-limited") throw new Error(rateLimitMessage);
      if (status.state === "verification-required" || status.state === "login-required") reason = status.state;
    } else if (!existsSync(path.join(userDataDir, "Default")) && !existsSync(credentialStatePath)) {
      reason = "login-required";
    } else {
      // Chromium can still hold a valid session even when storage-state.json is missing or stale.
      const result = await inspectAccountProfile(userDataDir, credentialStatePath, target.browser, async context => {
        assertCurrent();
        const probe = async () => {
          if (!(await context.cookies()).length) return false;
          try {
            const cookies = await options.keepAlive(context.request);
            if (cookies?.length) await context.addCookies(cookies);
          } catch (cause) {
            if (options.loginExpired?.(cause)) reason = "login-required";
            return false;
          }
          assertCurrent();
          await saveAccountCredentials(context, credentialStatePath);
          return true;
        };
        if (await probe()) return "verified";
        // QQ requires interactive verification. Don't load a second, hidden login page
        // during a manual sign-in or a scheduled session check.
        if (options.waitForWorkspace) return "login-required";
        const page = context.pages()[0] ?? await context.newPage();
        await page.goto(target.url ?? loginPages[options.platform], { waitUntil: "domcontentloaded", timeout: 30_000 })
          .catch(() => { throw new Error("后台登录检测页面加载失败，请检查网络"); });
        const deadline = Date.now() + 8_000;
        do {
          await delay(500);
          assertCurrent();
          const state = await pageState(options.platform, page, target.url).catch(() => "unknown" as const);
          if (state === "verification-required" || state === "login-required") return state;
          if (state === "logged-in" || state === "confirmed") break;
        } while (Date.now() < deadline);
        if (await probe()) return "verified";
        return "unknown";
      }).catch(() => {
        assertCurrent();
        accounts.rememberLogin(id, "unknown");
        throw new Error("后台登录检测失败，请检查网络和浏览器配置");
      });
      if (result === "verified") {
        assertCurrent();
        return { api: await request.newContext({ storageState: credentialStatePath }) };
      }
      if (result !== "unknown") reason = result;
    }
    assertCurrent();
    accounts.rememberLogin(id, reason);
    if (reason === "unknown") {
      if (options.platform === "baidu-drama" && error instanceof Error && error.message.startsWith("百度")) throw error;
      throw new Error("平台未能确认登录，请检查网络和账号权限后再试");
    }
    if (!interactive) throw new Error("账号需要登录或验证，已跳过本次自动采集");
  }

  const close = await accounts.openLogin(id);
  let keepWindow = false;
  const deadline = Date.now() + 180_000;
  let lastCookies = "";
  let lastProbe = 0;
  try {
    do {
      await delay(1000);
      assertCurrent();
      const live = liveProfile();
      if (live?.loginAccountKey !== key) throw new Error("登录窗口已关闭，未确认登录，本次未采集");
      const [status] = await accounts.status(id);
      progress?.(status.state === "verification-required" ? "待验证" : status.state === "logged-in" ? "检测中…" : "待登录");
      // Login pages can rotate cookies while the user is still entering an SMS code.
      if (options.waitForWorkspace) {
        if (status.state === "rate-limited") {
          keepWindow = true;
          throw new Error(rateLimitMessage);
        }
        if (status.state !== "logged-in") continue;
        const session = await verify();
        return { api: session.api };
      }
      const cookies = JSON.stringify(await live.context.cookies());
      if (status.state === "verification-required" || cookies === "[]" ||
        (cookies === lastCookies && Date.now() - lastProbe < 10_000)) continue;
      lastCookies = cookies;
      lastProbe = Date.now();
      const session = await verify().catch(() => undefined);
      if (session) {
        // The temporary login page is about to close. Use the verified, independent request context.
        return { api: session.api };
      }
    } while (Date.now() < deadline);
    if (options.waitForWorkspace) {
      keepWindow = true;
      throw new Error("等待登录超时，本次未采集。登录窗口已保留，请完成验证和登录后重新点击手动采集");
    }
    throw new Error("等待登录超时，本次未采集，请重新点击手动采集");
  } finally {
    if (!keepWindow) await close?.().catch(() => undefined);
  }
}
