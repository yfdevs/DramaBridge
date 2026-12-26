import { launchPlatformBrowserContext, releasePlatformBrowserContext, saveInstanceCredentials, browserIsHidden, setBrowserVisibility } from "@dramabridge/browser-window";
import { resolve } from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { PINDUODUO_LOGIN_EXPIRED_URL, PINDUODUO_MCN_ORIGIN } from "../shared/constants.js";
import { log } from "../shared/logger.js";
import type { PinduoduoDramaLoginState, PinduoduoDramaRuntimeOptions } from "../shared/types.js";
import { pinduoduoBrowserLaunchOptions } from "../shared/browser-options.js";
export { profileBrowser as profilePinduoduoBrowser, browserIsHidden as pinduoduoBrowserIsHidden, setBrowserVisibility as setPinduoduoBrowserVisibility } from "@dramabridge/browser-window";

export async function launchPinduoduoBrowserContext(
  userDataDir: string,
  options: PinduoduoDramaRuntimeOptions,
): Promise<BrowserContext> {
  const launchOptions = pinduoduoBrowserLaunchOptions(options.config?.browser);

  try {
    const context = await launchPlatformBrowserContext(userDataDir, {
      credentialStatePath: options.credentialStatePath,
      reuseLogin: true,
      ...launchOptions,
      hidden: options.config?.browser?.hidden,
    });
    const hidden = options.config?.browser?.hidden;
    if (process.platform === "win32" && launchOptions.headless === false && hidden !== undefined && browserIsHidden(context) !== hidden)
      await setBrowserVisibility(context, userDataDir, !hidden);
    log(
      options,
      "info",
      "runtime",
      "executablePath" in launchOptions
        ? "started browser with configured executable"
        : "started browser with Google Chrome channel",
    );
    return context;
  } catch (error) {
    log(options, "error", "runtime", "failed to start browser", {
      error,
    });
    throw Object.assign(
      new Error(
        "executablePath" in launchOptions
          ? "无法启动配置的浏览器，请检查可执行文件路径和浏览器安装"
          : "拼多多短剧需要本机安装 Google Chrome，请安装或修复 Chrome 后重启服务",
      ),
      { cause: error },
    );
  }
}

type AccountBrowser = {
  context: Promise<BrowserContext>;
  users: number;
  closing?: Promise<void>;
  idle?: NodeJS.Timeout;
  headless: boolean;
};
const accountBrowsers = new Map<string, AccountBrowser>();

function browserKey(directory: string) {
  const path = resolve(directory);
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function closeBrowser(key: string, entry: AccountBrowser) {
  clearTimeout(entry.idle);
  return entry.closing ??= entry.context.then(context => releasePlatformBrowserContext(key, context)).finally(() => {
    if (accountBrowsers.get(key) === entry) accountBrowsers.delete(key);
  });
}

// Before interactive login, release only an idle headless session for that account.
export async function closeIdlePinduoduoBrowsers(loginDirectory?: string) {
  await Promise.all([...accountBrowsers].map(([key, entry]) => {
    if (loginDirectory && (key !== browserKey(loginDirectory) || !entry.headless)) return;
    if (!entry.users) return closeBrowser(key, entry);
  }));
}

/** Both workflows acquire the same persistent profile, regardless of startup order. */
export async function acquirePinduoduoAccountBrowser(
  userDataDir: string, options: PinduoduoDramaRuntimeOptions, idleMs = 0,
) {
  const absolute = resolve(userDataDir);
  const key = browserKey(absolute);
  let entry = accountBrowsers.get(key);
  const headless = options.config?.browser?.headless ?? false;
  if (entry && !entry.users && headless !== entry.headless) await closeBrowser(key, entry);
  entry = accountBrowsers.get(key);
  while (entry?.closing) {
    await entry.closing;
    entry = accountBrowsers.get(key);
  }
  if (!entry) {
    const opened = launchPinduoduoBrowserContext(absolute, options);
    const created: AccountBrowser = { context: opened, users: 0, headless };
    accountBrowsers.set(key, created);
    const forget = () => { clearTimeout(created.idle); if (accountBrowsers.get(key) === created) accountBrowsers.delete(key); };
    void opened.then(context => context.once("close", () => { if (!created.closing) forget(); }), forget);
    entry = created;
  }
  const current = entry;
  clearTimeout(current.idle);
  current.users++;
  const context = await current.context;
  let released = false;
  return { context, release: async () => {
    if (released) return current.closing;
    released = true;
    if (--current.users || accountBrowsers.get(key) !== current) return;
    if (idleMs < 0) return;
    if (!idleMs) return closeBrowser(key, current);
    current.idle = setTimeout(() => {
      if (!current.users && accountBrowsers.get(key) === current)
        void closeBrowser(key, current).catch(() => undefined);
    }, idleMs).unref();
  } };
}

export async function testPinduoduoBrowserExecutable(
  executablePath: string,
): Promise<{ ok: boolean; message: string }> {
  const trimmedPath = executablePath.trim();
  let browser;
  try {
    browser = await chromium.launch({
      chromiumSandbox: true,
      headless: true,
      ...(trimmedPath ? { executablePath: trimmedPath } : { channel: "chrome" }),
    });
    return {
      ok: true,
      message: trimmedPath
        ? "浏览器路径可用，Playwright 已成功启动"
        : "未填写自定义路径，系统 Chrome 可用",
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

export function pinduoduoDramaLoginStateFromUrl(url: string | undefined): PinduoduoDramaLoginState {
  if (!url || url === "about:blank") {
    return "unknown";
  }

  if (url.startsWith(PINDUODUO_LOGIN_EXPIRED_URL) || url.includes("/register")) {
    return "login-required";
  }

  if (url.startsWith(PINDUODUO_MCN_ORIGIN)) {
    return "logged-in";
  }

  return "unknown";
}

export async function saveCredentialState(
  context: BrowserContext,
  options: PinduoduoDramaRuntimeOptions,
): Promise<void> {
  if (!options.credentialStatePath) {
    return;
  }

  await saveInstanceCredentials(context, options.credentialStatePath);
  log(options, "info", "runtime", "credential snapshot saved", {
    credentialStatePath: options.credentialStatePath,
  });
}
