import { launchPlatformBrowserContext } from "@dramabridge/browser-window";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import type { BrowserContext, Page } from "playwright";
import { loginQrCodeSelector, playletUrl } from "../automation/constants.js";
import { isWechatMiniProgramLoginUrl, waitForLoginIfNeeded } from "../automation/browser-session.js";
import { readMiniProgramPortalAccounts, selectMiniProgramPortalAccount, type WechatMiniProgramPortalAccount } from "../automation/portal-accounts.js";
import { uploadEpisodeVideosOnly } from "../automation/steps/episodes.js";
import { createLogger } from "../shared/logger.js";
import { configureWechatMiniProgramRuntimeSettings, type WechatMiniProgramRuntimeSettings } from "../shared/runtime-settings.js";
import type { PreparedEpisodeVideo } from "../shared/types.js";

const logger = createLogger("direct-upload");
export type WechatMiniProgramDirectUploadBrowserStatus = {
  launched: boolean;
  loginState: "not-launched" | "login-required" | "logged-in" | "unknown";
  activeUrl?: string;
  accounts: WechatMiniProgramPortalAccount[];
  currentAccountId?: string;
};
export type WechatMiniProgramDirectUploadRuntime = {
  getStatus(): WechatMiniProgramDirectUploadBrowserStatus;
  refreshStatus(): Promise<WechatMiniProgramDirectUploadBrowserStatus>;
  refreshAccounts(): Promise<WechatMiniProgramPortalAccount[]>;
  selectAccount(id: string): Promise<void>;
  focusBrowser(): Promise<void>;
  upload(input: {
    taskId: string;
    miniProgramId: string;
    resourceName: string;
    dramaName: string;
    episodeCount: number;
    episodeVideos: PreparedEpisodeVideo[];
    onAuthenticated?: (account: WechatMiniProgramPortalAccount) => void;
    onProgress?: (progress: { completed: number; total: number }) => void;
    signal?: AbortSignal;
  }): Promise<void>;
  closeBrowser(): Promise<void>;
  stop(): Promise<void>;
};
export type WechatMiniProgramDirectUploadRuntimeOptions = {
  userDataDir: string;
  settings: Partial<WechatMiniProgramRuntimeSettings>;
  onTaskInterrupted?: (reason: string, taskId?: string) => void;
};

export function startWechatMiniProgramDirectUploadRuntime(
  options: WechatMiniProgramDirectUploadRuntimeOptions,
  dependencies = { launch: launchPlatformBrowserContext, upload: uploadEpisodeVideosOnly, settle: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)) },
): WechatMiniProgramDirectUploadRuntime {
  configureWechatMiniProgramRuntimeSettings(options.settings);
  let context: BrowserContext | null = null;
  let launchPromise: Promise<BrowserContext> | null = null;
  let controlPage: Page | null = null;
  let loginState: WechatMiniProgramDirectUploadBrowserStatus["loginState"] = "unknown";
  let accounts: WechatMiniProgramPortalAccount[] = [];
  const active = new Map<string, { page: Page; accountId: string }>();
  let controlOperation: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = controlOperation.then(operation, operation);
    controlOperation = next.then(() => undefined, () => undefined);
    return next;
  };
  const currentAccount = () => accounts.find(a => a.current);
  const detectLogin = async (page: Page) => {
    if (page.isClosed()) return;
    if (isWechatMiniProgramLoginUrl(page.url()) || await page.locator(loginQrCodeSelector).first().isVisible().catch(() => false)) {
      loginState = "login-required"; accounts = [];
      if (active.size) options.onTaskInterrupted?.("微信小程序登录已退出，上传任务已中断");
    } else {
      loginState = new URL(page.url()).searchParams.has("token") ? "logged-in" : "unknown";
    }
  };
  const getContext = async (): Promise<BrowserContext> => {
    if (context) return context;
    if (launchPromise) return launchPromise;
    launchPromise = (async () => {
      await mkdir(path.resolve(options.userDataDir), { recursive: true });
      const launched = await dependencies.launch(path.resolve(options.userDataDir), {
        headless: false, slowMo: 20, viewport: null, acceptDownloads: true, ignoreDefaultArgs: ["--enable-automation"],
      });
      context = launched;
      launched.once("close", () => {
        if (context === launched) { context = null; controlPage = null; accounts = []; loginState = "unknown"; }
        if (active.size) options.onTaskInterrupted?.("微信小程序上传浏览器已关闭，任务已中断");
      });
      return launched;
    })().finally(() => { launchPromise = null; });
    return launchPromise;
  };
  const getControl = async () => {
    const browser = await getContext();
    if (controlPage && !controlPage.isClosed()) return controlPage;
    const page = browser.pages().find(p => !p.isClosed() && p.url() === "about:blank" && ![...active.values()].some(a => a.page === p)) ?? await browser.newPage();
    controlPage = page;
    page.on("domcontentloaded", () => { void detectLogin(page).catch(() => undefined); });
    page.on("close", () => {
      if (controlPage === page) {
        controlPage = null; accounts = [];
        if (active.size) options.onTaskInterrupted?.("小程序账号页面已关闭，任务已中断");
      }
    });
    return page;
  };
  const authenticate = async () => {
    const page = await getControl();
    await page.goto(playletUrl, { waitUntil: "domcontentloaded" });
    await waitForLoginIfNeeded(page, "视频集合上传");
    await detectLogin(page);
    if (loginState !== "logged-in") throw new Error("微信小程序尚未完成登录，请先登录并刷新小程序列表");
    return page;
  };
  const selectAccount = async (id: string) => {
    if (!id) throw new Error("请先为任务选择目标小程序");
    if (active.size) {
      if (currentAccount()?.id !== id || [...active.values()].some(task => task.accountId !== id)) throw new Error("仍有其他小程序任务在上传，结束前不能切换账号");
      return;
    }
    accounts = await selectMiniProgramPortalAccount(await authenticate(), id);
    logger.info("已确认视频集合上传小程序", { accountName: currentAccount()?.name, miniProgramId: id });
  };
  const closeBrowser = async () => {
    const browser = context ?? await launchPromise?.catch(() => null);
    if (browser) await browser.close().catch(() => undefined);
    context = null; controlPage = null; accounts = []; loginState = "unknown";
  };
  return {
    getStatus() {
      return { launched: Boolean(context), loginState: context ? loginState : "not-launched",
        activeUrl: controlPage?.url(), accounts: accounts.map(a => ({ ...a })), currentAccountId: currentAccount()?.id };
    },
    async refreshStatus() {
      if (controlPage && !controlPage.isClosed()) {
        await detectLogin(controlPage);
        if (loginState === "logged-in" && !accounts.length && !active.size) await this.refreshAccounts();
      }
      return this.getStatus();
    },
    refreshAccounts: () => serialize(async () => {
      if (active.size) throw new Error("上传期间不能刷新或切换小程序，请等待当前任务结束");
      accounts = await readMiniProgramPortalAccounts(await authenticate());
      return accounts.map(a => ({ ...a }));
    }),
    selectAccount: id => serialize(() => selectAccount(id)),
    async focusBrowser() {
      const page = await getControl();
      if (page.url() === "about:blank") await page.goto(playletUrl, { waitUntil: "domcontentloaded" });
      await page.bringToFront();
      await detectLogin(page);
    },
    async upload(input) {
      let page: Page | undefined;
      let succeeded = false;
      const onAbort = () => { void page?.close().catch(() => undefined); };
      try {
        page = await serialize(async () => {
          input.signal?.throwIfAborted();
          if (active.size >= 2 || active.has(input.taskId)) throw new Error("同一小程序最多同时上传两个任务");
          await selectAccount(input.miniProgramId);
          input.signal?.throwIfAborted();
          const taskPage = await (await getContext()).newPage();
          active.set(input.taskId, { page: taskPage, accountId: input.miniProgramId });
          taskPage.on("domcontentloaded", () => { void detectLogin(taskPage).catch(() => undefined); });
          taskPage.on("close", () => {
            if (active.has(input.taskId) && !input.signal?.aborted) options.onTaskInterrupted?.("任务上传标签页已关闭", input.taskId);
          });
          return taskPage;
        });
        input.signal?.addEventListener("abort", onAbort, { once: true });
        input.signal?.throwIfAborted();
        await page.goto(controlPage!.url(), { waitUntil: "domcontentloaded" });
        const account = (await readMiniProgramPortalAccounts(page)).find(a => a.current);
        if (account?.id !== input.miniProgramId) throw new Error("上传标签页的小程序与任务不一致，已停止上传");
        input.signal?.throwIfAborted();
        input.onAuthenticated?.(account);
        await dependencies.upload(page, { resourceName: input.resourceName, uploadBaseName: input.dramaName,
          episodeCount: input.episodeCount, episodeVideos: input.episodeVideos, videoAccountLabel: account.name,
          onProgress: input.onProgress, signal: input.signal });
        await dependencies.settle(10_000);
        input.signal?.throwIfAborted();
        succeeded = true;
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
        if (page && active.get(input.taskId)?.page === page) active.delete(input.taskId);
        if (page && (succeeded || input.signal?.aborted || options.settings.closeFailedTaskPages === "true")) await page.close().catch(() => undefined);
      }
    },
    closeBrowser,
    stop: closeBrowser,
  };
}
