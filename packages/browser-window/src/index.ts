import type { chromium, BrowserContext, Page } from "playwright";
import { inspectProfile, recoverProfileLogin, openInstanceProfile, openLoginProfile, type AccountLogin } from "./profiles.js";
import { applyBrowserVisibility, registerBrowserVisibility, browserIsHidden } from "./visibility.js";
export { browserIsHidden, setBrowserVisibility } from "./visibility.js";
export { profileBrowser } from "./profiles.js";

export { refreshSavedCookies, saveAccountCredentials, saveInstanceCredentials } from "./credentials.js";
export { readLoginSignals } from "./login-state.js";
export { accountBrowserPages, closeAccountLogins, releasePlatformBrowserContext, renameAccountLogin } from "./profiles.js";
export type { AccountLogin };

type LaunchOptions = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

/** Every platform instance and interactive login uses the same profile owner. */
export async function launchPlatformBrowserContext(
  userDataDir: string,
  options: LaunchOptions & { hidden?: boolean; reuseLogin?: boolean; credentialStatePath?: string; onCredentialWarning?: (message: string) => void } = {},
): Promise<BrowserContext> {
  const { reuseLogin, credentialStatePath, onCredentialWarning, ...launchOptions } = options;
  return openInstanceProfile(userDataDir, launchOptions.headless !== false, credentialStatePath,
    () => launchBrowser(userDataDir, launchOptions), onCredentialWarning, reuseLogin);
}

export function recoverSavedLogin(directory: string, file: string, browser?: AccountLogin["browser"]) {
  return recoverProfileLogin(directory, file, () => launchBrowser(directory, { ...browser, headless: true }));
}

export function inspectAccountProfile<T>(directory: string, file: string, browser: AccountLogin["browser"],
  inspect: (context: BrowserContext) => Promise<T>) {
  return inspectProfile(directory, file, () => launchBrowser(directory, { ...browser, headless: true }), inspect);
}

export function openAccountLogin(login: AccountLogin) {
  return openLoginProfile(login, () => launchBrowser(login.userDataDir, {
    ...login.browser,
    headless: false,
    acceptDownloads: true,
  }));
}

/** Size platform windows to two thirds of the available width and three quarters of the height. */
async function launchBrowser(
  userDataDir: string,
  options: LaunchOptions & { hidden?: boolean; fallbackChannel?: string },
): Promise<BrowserContext> {
  // A shared desktop chunk can be loaded before a platform configures its browser root.
  // Playwright captures that root on import, so load it only at the runtime boundary.
  const { chromium } = await import("playwright");
  const { hidden, fallbackChannel, ...browserOptions } = options;
  const launch = (channel?: string) => chromium.launchPersistentContext(userDataDir, {
    ...browserOptions,
    chromiumSandbox: true,
    ...(hidden && process.platform === "win32" ? { args: [...(options.args ?? []), "--start-minimized"] } : {}),
    channel,
    ...(options.headless === false ? { viewport: null } : {}),
  });
  // Only retry a missing installation. A locked profile or a startup failure must surface.
  const context = await launch(options.channel ?? (options.executablePath ? undefined : "chromium")).catch(error => {
    if (!fallbackChannel || options.executablePath || !/Chromium distribution .* is not found/i.test(String(error))) throw error;
    return launch(fallbackChannel);
  });
  // Playwright defaults to headless. Background checks need no native window.
  if (options.headless !== false) return context;
  registerBrowserVisibility(context, userDataDir, process.platform === "win32" && (hidden ?? false));

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const bounds = await page.evaluate(() => {
      // Chromium exposes monitor offsets in CSS pixels, matching CDP bounds
      // even on scaled displays or monitors to the left of the primary one.
      const screen = window.screen as Screen & { availLeft: number; availTop: number };
      return {
        left: screen.availLeft,
        top: screen.availTop,
        width: Math.round((screen.availWidth * 2) / 3),
        height: Math.round((screen.availHeight * 3) / 4),
      };
    });
    const windows = new Map<number, Promise<void>>();

    const applyBounds = async (target: Page) => {
      const session = await context.newCDPSession(target);
      try {
        const { windowId } = await session.send("Browser.getWindowForTarget");
        let pending = windows.get(windowId);
        if (!pending) {
          pending = (async () => {
            if (browserIsHidden(context)) {
              await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
              return;
            }
            // A profile may restore a maximized/minimized window. Chromium
            // requires restoring it before setting position and dimensions.
            await session.send("Browser.setWindowBounds", {
              windowId,
              bounds: { windowState: "normal" },
            });
            await session.send("Browser.setWindowBounds", { windowId, bounds });
          })();
          windows.set(windowId, pending);
        }
        await pending;
        await applyBrowserVisibility(context);
      } finally {
        await session.detach().catch(() => undefined);
      }
    };

    // Popups can create additional native windows. Tabs in an existing window
    // share its windowId and do not need another resize.
    context.on("page", (target) => {
      void applyBounds(target).catch((error: unknown) => {
        if (!target.isClosed())
          console.warn("[browser-window] 无法设置浏览器窗口大小和位置", error);
      });
    });
    await Promise.all(context.pages().map(applyBounds));
    return context;
  } catch (error) {
    await context.close().catch(() => undefined);
    throw error;
  }
}
