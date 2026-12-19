import type { chromium } from "playwright";
import type { PinduoduoDramaBrowserOptions } from "./types.js";

/** Both login and task windows use the configured local browser, defaulting to system Chrome. */
export function pinduoduoBrowserLaunchOptions(browser: PinduoduoDramaBrowserOptions = {}) {
  const executablePath = browser.executablePath?.trim();
  return {
    ...(executablePath ? { executablePath } : { channel: "chrome" as const }),
    args: ["--disable-blink-features=AutomationControlled"],
    extraHTTPHeaders: { "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" },
    headless: browser.headless ?? false,
    ignoreDefaultArgs: ["--enable-automation"],
    locale: "zh-CN",
    slowMo: browser.slowMo ?? 0,
    timezoneId: "Asia/Shanghai",
    viewport: null,
    acceptDownloads: true,
  } satisfies NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;
}
