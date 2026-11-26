import { existsSync } from "node:fs";
import { app, shell, session } from "electron";
import Store from "electron-store";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  YoutubePythonRuntime,
  YoutubeWebServer,
  YoutubeBrowserSessions,
  applyYoutubeBrowserRights,
  type YoutubeBrowserCredential,
  type Json,
  type YoutubeSettings,
} from "@dramabridge/youtube-automation";
import { trpcIpc as ipcMain } from "../../ipc";
import { resolveGlobalPlatformDirectories } from "../../global-app-config";
import { createElectronPlatformLogger } from "../../platform-logger";
import { dispatchInternalBaiduRequest } from "../../local-api";
import { selectDirectory, playwrightBrowsersPath } from "../shared";
import { youtubeMediaDirectories } from "./media-tools";
import { readYoutubeSavedData } from "./saved-data";

type Config = YoutubeSettings & {
  pythonExecutable: string;
  webPort: number;
};
const defaults: Config = {
  pythonExecutable: "",
  proxy: "http://127.0.0.1:7897",
  paused: false,
  webPort: 18440,
};
const runtime = new YoutubePythonRuntime();
const web = new YoutubeWebServer();
let store: Store<{ config: Config }> | undefined;
let browserStore: Store<{ accounts: Record<string, YoutubeBrowserCredential> }> | undefined;
function browserCredentialsStore(): Store<{ accounts: Record<string, YoutubeBrowserCredential> }> {
  return (browserStore ??= new Store<{ accounts: Record<string, YoutubeBrowserCredential> }>({
    name: "youtube-drama-browser-credentials",
    defaults: { accounts: {} },
  }));
}
const browserSessions = new YoutubeBrowserSessions(() => {
  return {
    beforeLaunch: () => {
      process.env.PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsersPath();
    },
    directory: path.join(directories().runDataDir, "browser-profiles-v2"),
    proxy: config().proxy,
    all: () => browserCredentialsStore().get("accounts"),
    read: (id: string) => browserCredentialsStore().get("accounts")[id],
    write: (id: string, credential: YoutubeBrowserCredential | undefined) => {
      const accounts = { ...browserCredentialsStore().get("accounts") };
      if (credential) accounts[id] = credential;
      else delete accounts[id];
      browserCredentialsStore().set("accounts", accounts);
    },
  };
});
const settingsStore = () => {
  if (!store) {
    store = new Store({ name: "youtube-drama-config", defaults: { config: defaults } });
    const existing = store.get("config");
    const { webAccessCode: _removed, ...clean } = existing as Config & { webAccessCode?: string };
    if (_removed !== undefined || !existing.webPort)
      store.set("config", { ...defaults, ...clean, webPort: existing.webPort || defaults.webPort });
  }
  return store;
};
const config = () => ({ ...defaults, ...settingsStore().get("config") });

function directories() {
  return resolveGlobalPlatformDirectories("youtube-drama", {
    runDataDir: path.join(app.getPath("userData"), ".drama-runs", "youtube-drama"),
    localMaterialRoot: "",
  });
}
function logDir() {
  return path.join(directories().runDataDir, "logs");
}
function logger() {
  return createElectronPlatformLogger({
    platform: "youtube-drama",
    logDir: logDir(),
    scope: "python",
  });
}

function validateConfig(value: Config): Config {
  if (value.pythonExecutable.includes("\0") || value.pythonExecutable.length > 4096)
    throw new Error("请选择有效的 Python 启动文件");
  if (value.proxy) {
    const proxy = new URL(value.proxy);
    if (
      !["http:", "https:"].includes(proxy.protocol) ||
      !proxy.hostname ||
      proxy.username ||
      proxy.password ||
      proxy.hash
    )
      throw new Error("YouTube 代理必须是有效的 HTTP(S) 地址");
  }
  if (!Number.isInteger(value.webPort) || value.webPort < 1 || value.webPort > 65535)
    throw new Error("Web 端口应为 1–65535");
  return {
    webPort: value.webPort,
    pythonExecutable: value.pythonExecutable.trim(),
    proxy: value.proxy.trim(),
    paused: Boolean(value.paused),
  };
}

function options() {
  const current = validateConfig(config());
  const require = createRequire(import.meta.url);
  const ffmpeg = require("ffmpeg-static") as string;
  const ffprobe =
    process.platform === "darwin" && process.arch === "arm64"
      ? path.join(
          path.dirname(require.resolve("@ffprobe-installer/darwin-arm64/package.json")),
          "ffprobe",
        )
      : (require("ffprobe-static") as { path: string }).path;
  return {
    sourceDirectory: app.isPackaged
      ? path.join(process.resourcesPath, "youtube-automation")
      : path.join(app.getAppPath(), "packages", "youtube-automation", "python"),
    workingDirectory: directories().runDataDir,
    pythonExecutable: current.pythonExecutable,
    mediaDirectories: youtubeMediaDirectories(
      ffmpeg.replace("app.asar", "app.asar.unpacked"),
      ffprobe.replace("app.asar", "app.asar.unpacked"),
    ),
    settings: { proxy: current.proxy, paused: current.paused },
    download: async (url: string, signal: AbortSignal) => {
      const direct = session.fromPartition("youtube-drama-python-download-direct");
      if (current.proxy) {
        const proxy = session.fromPartition("youtube-drama-python-download-proxy");
        await proxy.setProxy({ proxyRules: current.proxy });
        try {
          const response = await proxy.fetch(url, { signal });
          if (response.ok) return response;
          await response.body?.cancel();
        } catch (error) {
          if (signal.aborted) throw error;
        }
      }
      await direct.setProxy({ mode: "direct" });
      return direct.fetch(url, { signal });
    },
    netdisk: async (request: { path: string; body: Json }) => {
      const result = await dispatchInternalBaiduRequest({
        method: request.body === null ? "GET" : "POST",
        url: new URL("http://127.0.0.1/api" + request.path),
        body: request.body,
        signal: AbortSignal.timeout(40_000),
      }, "youtube-drama");
      return result.data as Json;
    },
    browser: async (request: {
      action: string;
      accountId: string;
      taskId: string;
      videoId?: string;
    }) => {
      const assertActive = async () => {
        if (!runtime.status().running) throw new Error("YouTube 服务已停止");
        const task = await runtime.request<{
          status: string;
          payload: { accountId?: string; rightsManagement?: boolean };
        }>(`/api/tasks/${request.taskId}`);
        if (
          !["uploading", "processing"].includes(task.status) ||
          !task.payload.rightsManagement ||
          (task.payload.accountId ?? "default") !== request.accountId
        )
          throw new Error("任务已停止或账号不匹配，已停止网页操作");
      };
      await assertActive();
      if (request.action === "check")
        return (await browserSessions.check(request.accountId, assertActive)) as unknown as Json;
      await browserSessions.withVideo(
        request.accountId,
        request.videoId!,
        assertActive,
        applyYoutubeBrowserRights,
      );
      return { saved: true };
    },
    saveSettings: (settings: Partial<YoutubeSettings>) =>
      settingsStore().set("config", validateConfig({ ...config(), ...settings })),
    log: (line: string) =>
      logger().info(line.replace(/(https?:\/\/\S*oauth\S*)\?\S+/gi, "$1?[redacted]")),
  };
}

export const stopYoutubeRuntime = () => {
  void browserSessions.close();
  void web.stop();
  runtime.dispose();
};
export const stopYoutubeService = async () => {
  await runtime.stop();
  await browserSessions.close();
};
export const youtubeRunningCount = () => (runtime.status().running ? 1 : 0);
export const youtubeRuntimeSummary = () => ({
  platform: "youtube-drama",
  ...runtime.status(),
  logDir: logDir(),
  webUrls: web.urls(),
});
export const openYoutubeLogs = () => shell.openPath(logDir());

async function requestYoutubeData(route: string, body?: Json): Promise<Json> {
  const browserRoute =
    /^\/api\/accounts\/(default|[a-f0-9]{32})\/browser\/(check|start|save|cancel|forget)$/.exec(
      route,
    );
  if (browserRoute) {
    if (body === undefined) throw new Error("浏览器凭证操作需要提交请求");
    const accountData = await runtime.request<{ accounts: { id: string }[] }>("/api/accounts");
    const [, id, action] = browserRoute;
    if (!accountData.accounts.some((account) => account.id === id))
      throw new Error("YouTube 账号不存在");
    if (action === "start") {
      const reuseAccountId =
        body && typeof body === "object" && !Array.isArray(body) ? body.reuseAccountId : undefined;
      if (
        reuseAccountId !== undefined &&
        (typeof reuseAccountId !== "string" ||
          !accountData.accounts.some((account) => account.id === reuseAccountId))
      )
        throw new Error("复用的登录账号不存在");
      return (await browserSessions.start(
        id,
        reuseAccountId as string | undefined,
      )) as unknown as Json;
    }
    if (action === "save") return (await browserSessions.save(id)) as unknown as Json;
    if (action === "cancel") {
      await browserSessions.cancel(id);
      return { cancelled: true };
    }
    if (action === "forget") {
      await browserSessions.forget(id);
      return { cleared: true };
    }
    return (await browserSessions.check(id)) as unknown as Json;
  }
  if (!runtime.status().running && body === undefined)
    return attachBrowserStatus(
      route,
      readYoutubeSavedData(directories().runDataDir, route, { paused: config().paused }) as Json,
    );
  const deleting = /^\/api\/accounts\/(default|[a-f0-9]{32})\/delete$/.exec(route);
  if (deleting && browserSessions.status(deleting[1]).busy)
    throw new Error("浏览器正在执行任务，暂时无法删除账号");
  const result = await runtime.request(route, body);
  if (deleting) await browserSessions.forget(deleting[1]);
  return attachBrowserStatus(route, result);
}

function attachBrowserStatus(route: string, value: Json): Json {
  if (route !== "/api/accounts" || !value || typeof value !== "object" || Array.isArray(value))
    return value;
  const data = value as { accounts?: { id: string; [key: string]: Json }[] };
  return {
    ...value,
    accounts: (data.accounts ?? []).map((account) => ({
      ...account,
      browser: browserSessions.status(account.id) as unknown as Json,
    })),
  };
}

async function startYoutubeWeb() {
  await web.start({
    port: config().webPort,
    directory: path.join(app.getAppPath(), "dist"),
    status: () => ({ ...runtime.status(), logDir: "" }),
    request: requestYoutubeData,
  });
}

export function registerYoutubeHandlers() {
  const configurationResult = () => ({
    config: config(),
    path: settingsStore().path,
    dataDirectory: directories().runDataDir,
    credentialsImported: existsSync(
      path.join(directories().runDataDir, "data", "credentials", "client_secret.json"),
    ),
  });
  ipcMain.handle("youtube-drama:config:get", configurationResult);
  ipcMain.handle("youtube-drama:environment:check", () => runtime.inspectEnvironment(options()));
  ipcMain.handle("youtube-drama:config:save", async (_event, value: Partial<Config>) => {
    if (runtime.status().running || runtime.status().starting || runtime.status().installing)
      throw new Error("请先停止 YouTube 服务，再修改配置");
    const next = validateConfig({
      ...config(),
      pythonExecutable:
        typeof value.pythonExecutable === "string"
          ? value.pythonExecutable
          : config().pythonExecutable,
      proxy: typeof value.proxy === "string" ? value.proxy : config().proxy,
      webPort: typeof value.webPort === "number" ? value.webPort : config().webPort,
    });
    const portChanged = next.webPort !== config().webPort;
    settingsStore().set("config", next);
    if (portChanged) await web.stop();
    return configurationResult();
  });
  ipcMain.handle("youtube-drama:config:select-python", async (event) =>
    selectDirectory(event, { title: "选择 Python 3.12 启动文件", properties: ["openFile"] }),
  );
  ipcMain.handle("youtube-drama:credentials:import", async (event) => {
    if (runtime.status().running)
      throw new Error("请先停止 YouTube 服务，再更换 Google 客户端凭据");
    const file = await selectDirectory(event, {
      title: "选择 Google 桌面应用 client_secret.json",
      properties: ["openFile"],
      filters: [{ name: "Google OAuth JSON", extensions: ["json"] }],
    });
    if (!file) return null;
    const raw = await readFile(file, "utf8");
    if (Buffer.byteLength(raw) > 65536) throw new Error("Google 客户端凭据文件过大");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
      installed?: {
        client_id?: string;
        client_secret?: string;
        auth_uri?: string;
        token_uri?: string;
      };
    };
    const client = parsed.installed;
    if (
      !client?.client_id ||
      !client.client_secret ||
      client.auth_uri !== "https://accounts.google.com/o/oauth2/auth" ||
      ![
        "https://oauth2.googleapis.com/token",
        "https://accounts.google.com/o/oauth2/token",
      ].includes(client.token_uri ?? "")
    )
      throw new Error("需要 Google 桌面应用的 OAuth 客户端凭据，不是网页应用或令牌文件");
    const directory = path.join(directories().runDataDir, "data", "credentials");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "client_secret.json"), JSON.stringify(parsed), {
      mode: 0o600,
    });
    return { imported: true };
  });
  ipcMain.handle("youtube-drama:oauth:open-test-users", async () => {
    const url = new URL("https://console.cloud.google.com/auth/audience");
    try {
      const raw = await readFile(
        path.join(directories().runDataDir, "data", "credentials", "client_secret.json"),
        "utf8",
      );
      const credentials = JSON.parse(raw) as { installed?: { project_id?: unknown } };
      const project = credentials.installed?.project_id;
      if (typeof project === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(project))
        url.searchParams.set("project", project);
    } catch {
      /* Google Cloud can select the project when credentials are unavailable. */
    }
    await shell.openExternal(url.href);
  });
  ipcMain.handle("youtube-drama:web:open", async (_event, url?: string) => {
    await startYoutubeWeb();
    const target = url ?? web.urls()[0];
    if (!target || !web.urls().includes(target)) throw new Error("Web 访问地址无效，请刷新后重试");
    await shell.openExternal(target);
  });
  ipcMain.handle("youtube-drama:service:status", () => youtubeRuntimeSummary());
  ipcMain.handle("youtube-drama:service:start", async () => {
    await runtime.start(options());
    try {
      await startYoutubeWeb();
    } catch (error) {
      await runtime.stop();
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
        const portError = new Error("Web 端口已被占用，请修改端口后重试");
        Object.assign(portError, { cause: error });
        throw portError;
      }
      throw error;
    }
    return youtubeRuntimeSummary();
  });
  ipcMain.handle("youtube-drama:service:stop", async () => {
    await stopYoutubeService();
    return youtubeRuntimeSummary();
  });
  ipcMain.handle("youtube-drama:environment:install", () => {
    if (runtime.status().running || runtime.status().starting || runtime.status().installing)
      throw new Error("请先停止服务，并等待当前操作完成");
    void runtime
      .installDependencies(options())
      .catch((error) => logger().error("Python 环境准备失败", { error }));
    return { started: true };
  });
  ipcMain.handle("youtube-drama:api:request", async (_event, route: string, body?: Json) => {
    if (typeof route !== "string") throw new Error("无效的 YouTube 请求");
    const bodyLimit = 65536;
    if (body !== undefined && Buffer.byteLength(JSON.stringify(body)) > bodyLimit)
      throw new Error("请求内容过大");
    const result = await requestYoutubeData(route, body);
    if (route === "/api/oauth/start") {
      const url = new URL(String((result as { url?: string }).url ?? ""));
      if (
        url.protocol !== "https:" ||
        url.hostname !== "accounts.google.com" ||
        url.username ||
        url.password
      )
        throw new Error("Google 授权地址无效");
      await shell.openExternal(url.href);
    }
    return result;
  });
}
