import path from "node:path";
import { launchPlatformBrowserContext, saveAccountCredentials } from "@dramabridge/browser-window";
import type { BrowserContext, Page } from "playwright";

export function persistKuaishouCredentials(context: BrowserContext, file: string, onWarning?: (message: string) => void) {
  return saveAccountCredentials(context, file, onWarning, "快手");
}

type Entry = {
  context: BrowserContext;
  users: number;
  closed: boolean;
  closing?: Promise<void>;
  credentialStatePath?: string;
  flush: () => Promise<void>;
  dispose: () => void;
};
const sessions = new Map<string, Promise<Entry>>();

/** One persistent profile per account; each caller owns only its own tabs. */
export async function openKuaishouBrowserContext(userDataDir: string, options: {
  credentialStatePath?: string;
  headless?: boolean;
  slowMo?: number;
  channel?: string;
  onWarning?: (message: string) => void;
  onError?: (error: unknown) => void;
} = {}): Promise<BrowserContext> {
  const absolute = path.resolve(userDataDir);
  const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
  for (;;) {
    let pending = sessions.get(key);
    if (!pending) {
      pending = (async (): Promise<Entry> => {
        const context = await launchPlatformBrowserContext(absolute, {
          headless: options.headless ?? false, slowMo: options.slowMo ?? 0, channel: options.channel,
          credentialStatePath: options.credentialStatePath, onCredentialWarning: options.onWarning,
        });
        try {
          const entry: Entry = { context, users: 0, closed: false, credentialStatePath: options.credentialStatePath,
            flush: async () => { if (entry.credentialStatePath && !entry.closed) await persistKuaishouCredentials(context, entry.credentialStatePath, options.onWarning); },
            dispose: () => undefined };
          let saving: Promise<void> | undefined;
          const save = () => {
            if (entry.closed || saving) return;
            saving = entry.flush().catch(error => options.onError?.(error)).finally(() => { saving = undefined; });
          };
          const navigations = new Map<Page, () => void>();
          const watch = (page: Page) => {
            const navigation = () => save();
            page.on("framenavigated", navigation);
            navigations.set(page, navigation);
            page.once("close", () => navigations.delete(page));
          };
          context.pages().forEach(watch);
          context.on("page", watch);
          const timer = setInterval(save, 3000);
          timer.unref();
          entry.dispose = () => {
            clearInterval(timer);
            context.off("page", watch);
            for (const [page, listener] of navigations) page.off("framenavigated", listener);
            navigations.clear();
          };
          context.once("close", () => {
            entry.closed = true;
            entry.dispose();
            if (sessions.get(key) === pending) sessions.delete(key);
          });
          return entry;
        } catch (error) { await context.close().catch(() => undefined); throw error; }
      })();
      sessions.set(key, pending);
    }
    let entry: Entry;
    try { entry = await pending; }
    catch (error) { if (sessions.get(key) === pending) sessions.delete(key); throw error; }
    if (entry.closing) { await entry.closing; continue; }
    if (entry.closed) { if (sessions.get(key) === pending) sessions.delete(key); continue; }
    if (options.credentialStatePath && entry.credentialStatePath && path.resolve(options.credentialStatePath) !== path.resolve(entry.credentialStatePath))
      throw new Error("同一快手浏览器目录配置了不同的账号凭证文件，请检查账号配置");
    entry.credentialStatePath ??= options.credentialStatePath;
    const pages = new Set<Page>(entry.users === 0 ? entry.context.pages() : []);
    entry.users++;
    let closing: Promise<void> | undefined;
    let released = false;
    const flushBeforeClose = async () => {
      // Keep the last atomic snapshot if Chromium stops answering storageState.
      // Closing the context also releases the pending Playwright request.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([entry.flush(), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("关闭浏览器时保存登录凭证超时")), 10_000);
        })]);
      } catch (error) {
        options.onError?.(error);
      } finally {
        clearTimeout(timer);
      }
    };
    const listeners: Array<{ event: string; listener: (...args: unknown[]) => void }> = [];
    const close = () => closing ??= (async () => {
      if (!released) {
        released = true;
        for (const { event, listener } of listeners) entry.context.off(event as "close", listener);
        entry.users--;
      }
      if (entry.closed) return;
      if (entry.users === 0 && !entry.closed) {
        entry.closing = (async () => {
          entry.dispose();
          // Chromium may clear session cookies as the final page closes. The
          // last snapshot must be captured before closing pages, never after.
          try { await flushBeforeClose(); }
          finally {
            await Promise.all([...pages].map(page => page.close().catch(() => undefined)));
            await entry.context.close();
          }
        })();
        await entry.closing;
      } else {
        await flushBeforeClose();
        await Promise.all([...pages].map(page => page.close().catch(() => undefined)));
      }
    })().catch(error => {
      closing = undefined;
      throw error;
    });
    const scoped = new Proxy(entry.context, {
      get(target, property) {
        if (property === "close") return close;
        if (property === "pages") return () => [...pages].filter(page => !page.isClosed());
        if (property === "newPage") return async () => {
          if (released) throw new Error("快手浏览器会话已停止");
          const page = await target.newPage();
          if (released) {
            await page.close().catch(() => undefined);
            throw new Error("快手浏览器会话已停止");
          }
          pages.add(page);
          page.once("close", () => pages.delete(page));
          return page;
        };
        if (property === "on" || property === "once") return (event: string, listener: (...args: unknown[]) => void) => {
          listeners.push({ event, listener }); target[property](event as "close", listener); return scoped;
        };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return scoped;
  }
}
