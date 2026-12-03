import { app, shell } from "electron";
import Store from "electron-store";
import { join } from "node:path";
import { startServer, type RunningServer } from "@dramabridge/folio";
import { logMain } from "../../main-logger";
import { trpcIpc } from "../../ipc";
import { openWebUrl, windowsWebBrowsers } from "../../core/open-web-url";

let store: Store<{ port: number }>;
let pending: Promise<RunningServer> | undefined;
let closing = false;

export function getFolioServer() {
  if (closing) return Promise.reject(new Error("协作服务正在关闭"));
  if (!pending) {
    pending = (async () => {
      store ??= new Store({ name: "folio", defaults: { port: 3011 } });
      return startServer({ dataDir: join(app.getPath("userData"), "folio"), host: "0.0.0.0", port: store.get("port"), guestNameFromIp: true });
    })().catch(error => { pending = undefined; throw error; });
  }
  return pending;
}

export function initializeFolio() {
  void getFolioServer().catch(error => logMain("error", "Folio startup failed", error));
}

export async function openFolioPath(path: string) {
  const server = await getFolioServer();
  const url = server.lanUrls[0] ?? server.baseUrl;
  await openWebUrl(`${url}${path}`, {
    openExternal: address => shell.openExternal(address),
    platform: process.platform,
    browsers: async () => {
      const installed = windowsWebBrowsers(process.env);
      // The app's shared Playwright Chromium is a last resort when Windows has no browser association.
      try {
        const { chromium } = await import("playwright");
        installed.push({ executable: chromium.executablePath(), args: ["--no-first-run", `--user-data-dir=${join(app.getPath("userData"), "folio-browser")}`] });
      } catch { /* Installed browsers remain usable if the bundled engine is unavailable. */ }
      return installed;
    },
  });
}

export function registerFolioHandlers() {
  trpcIpc.handle("folio:workspace:open", () => openFolioPath("/"));
}

export async function stopFolio() {
  closing = true;
  const server = await pending?.catch(() => undefined);
  await server?.stop();
  pending = undefined;
}
