import { registerCollectionAccountHandlers } from "../shared/collection-accounts";
import { existsSync } from "node:fs";
import { app, shell, session } from "electron";
import Store from "electron-store";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  YoutubePythonRuntime,
  YoutubeWebServer,
  YoutubeBrowserSessions,
  applyYoutubeBrowserRights,
  uploadYoutubeInBrowser,
  reconcileYoutubeUpload,
  verifyYoutubeStudioChannel,
  type YoutubeBrowserUpload,
  type YoutubeUploadCheckpoint,
  resolveYoutubeBrowserExecutable,
  testYoutubeBrowserExecutable,
  type YoutubeBrowserCredential,
  type Json,
  type YoutubeSettings,
} from "@dramabridge/youtube-automation";
import { trpcIpc as ipcMain } from "../../ipc";
import { resolveGlobalPlatformDirectories } from "../../global-app-config";
import { createElectronPlatformLogger } from "../../platform-logger";
import { dispatchInternalBaiduRequest } from "../../local-api";
import { ExternalApiError } from "../baidu-netdisk/external-downloads";
import { selectDirectory, playwrightBrowsersPath } from "../shared";
import { youtubeMediaDirectories } from "./media-tools";
import { readYoutubeSavedData } from "./saved-data";
import { openYoutubeBrowserStorage, type YoutubeBrowserStorage } from "./browser-storage";

import { concurrencyFields, defaultConcurrency, validateConcurrency, type YoutubeConcurrency } from "../../../src/platforms/youtube-drama/concurrency";

type Config = YoutubeSettings & {
  concurrency: YoutubeConcurrency;
  pythonExecutable: string;
  browserExecutablePath:string;
  webPort: number;
};
const defaults: Config = {
  concurrency: defaultConcurrency,
  pythonExecutable: "",
  browserExecutablePath:"",
  proxy: "http://127.0.0.1:7897",
  paused: false,
  webPort: 18440,
};
const runtime = new YoutubePythonRuntime();
const web = new YoutubeWebServer();
let store: Store<{ config: Config }> | undefined;
let browserStore: Store<YoutubeBrowserStorage> | undefined;
let browserStoreRoot: string | undefined;
let uploadJournal: Store<{uploads:Record<string,YoutubeUploadCheckpoint>}> | undefined;
const googleLogins = new Set<string>();
function browserCredentialsStore(): Store<YoutubeBrowserStorage> {
  const root=directories().runDataDir;
  if(!browserStore||browserStoreRoot!==root){
    browserStore=openYoutubeBrowserStorage(root,()=>{
      if(!existsSync(path.join(app.getPath("userData"),"youtube-drama-browser-credentials.json")))return {};
      return new Store<{accounts:Record<string,YoutubeBrowserCredential>}>({name:"youtube-drama-browser-credentials",defaults:{accounts:{}}}).get("accounts");
    });
    browserStoreRoot=root;
  }
  return browserStore;
}
const browserSessions = new YoutubeBrowserSessions(() => {
  return {
    onCleanupWarning: (message) => logger().warn(message),
    beforeLaunch: () => {
      process.env.PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsersPath();
    },
    directory: path.join(directories().runDataDir, "browser-profiles-v2"),
    proxy: config().proxy,
    browserExecutablePath:config().browserExecutablePath,
    all: () => browserCredentialsStore().get("accounts"),
    savedLogins: () => browserCredentialsStore().get("logins"),
    writeLogin: (id,value) => browserCredentialsStore().set("logins",{...browserCredentialsStore().get("logins"),[id]:value}),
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
    const concurrency = { ...defaultConcurrency, ...existing.concurrency };
    let needsUpdate = _removed !== undefined || !existing.webPort;
    for (const { key, max } of concurrencyFields) {
      if (concurrency[key] > max) {
        concurrency[key] = max;
        needsUpdate = true;
      }
    }
    if (needsUpdate)
      store.set("config", { ...defaults, ...clean, concurrency, webPort: existing.webPort || defaults.webPort });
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
  if(typeof value.browserExecutablePath!=="string"||value.browserExecutablePath.includes("\0")||value.browserExecutablePath.length>4096)
    throw new Error("请选择有效的浏览器程序路径");
  value.browserExecutablePath=value.browserExecutablePath.trim().replace(/^"(.*)"$/,"$1");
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
    concurrency: validateConcurrency(value.concurrency),
    webPort: value.webPort,
    pythonExecutable: value.pythonExecutable.trim(),
    browserExecutablePath:value.browserExecutablePath,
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
    settings: { proxy: current.proxy, paused: current.paused, concurrency: current.concurrency },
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
      const control = /\/(pause|resume)$/.exec(request.path)?.[1];
      // Python waits 35s. Leave 8s for the native command and 2s for its reply.
      const signal = AbortSignal.timeout(control ? 25_000 : 30_000);
      try {
        const result = await dispatchInternalBaiduRequest({
          method: request.body === null ? "GET" : "POST",
          url: new URL("http://127.0.0.1/api" + request.path),
          body: request.body,
          signal,
        }, "youtube-drama");
        return result.data as Json;
      } catch (error) {
        // The pipe forwards the message only. Preserve state-change codes for reconciliation.
        if (error instanceof ExternalApiError) throw new Error(`[${error.code}] ${error.message}`, { cause: error });
        if (control && signal.aborted && error === signal.reason) {
          const action = control === "pause" ? "暂停下载" : "继续下载";
          throw new Error(`[NETDISK_BRIDGE_TIMEOUT] ${action}等待网盘客户端超过 25 秒，已跳过这次操作`, { cause: error });
        }
        throw error;
      }
    },
    browser: async (request: {
      action: string;
      accountId: string;
      taskId: string;
      videoId?: string;
      episodeTitle?: string;
      contentIdMatching?: boolean;
      upload?: YoutubeBrowserUpload;
    }) => {
      const assertActive = async () => {
        if (!runtime.status().running) throw new Error("YouTube 服务已停止");
        const task = await runtime.request<{
          status: string;
          payload: { accountId?: string; rightsManagement?: boolean; uploadMethod?: string; channelId?: string;browserChannelKey?:string };
        }>(`/api/tasks/${request.taskId}`);
        if(!["uploading","processing"].includes(task.status))throw new Error(`任务当前状态为 ${task.status}，已停止网页操作`);
        if (task.payload.uploadMethod !== "browser") throw new Error("此任务未启用浏览器上传");
        if (request.action === "upload" && !!task.payload.rightsManagement !== !!request.upload?.rightsManagement)
          throw new Error("上传方式与任务版权维护设置不一致，已停止网页操作");
        if (request.action === "rights" && !task.payload.rightsManagement) throw new Error("此任务未开启版权维护");
        if((task.payload.accountId??"default")!==request.accountId)throw new Error("请求频道与任务绑定频道不匹配，已停止网页操作");
        const bound=browserSessions.status(request.accountId);
        if (task.payload.uploadMethod === "browser" && (task.payload.browserChannelKey?task.payload.browserChannelKey!==bound.channelKey:task.payload.channelId!==bound.channelId))
          throw new Error("任务绑定频道已变化，请核对账号后重新添加任务");
      };
      await assertActive();
      if (request.action === "check")
        return (await browserSessions.check(request.accountId, assertActive)) as unknown as Json;
      if (request.action === "upload") {
        const upload = request.upload;
        if (!upload || typeof upload.file !== "string" || typeof upload.uploadKey !== "string" || upload.uploadKey.length > 256 ||
          typeof upload.title !== "string" || upload.title.length > 100 || typeof upload.description !== "string" || upload.description.length > 5000 ||
          !["private","unlisted","public"].includes(upload.privacy) || !Array.isArray(upload.tags) || upload.tags.some(tag => typeof tag !== "string")) throw new Error("无效的浏览器上传参数");
        const root = await realpath(path.join(directories().runDataDir, "work", "tasks", request.taskId));
        const file = await realpath(upload.file);
        const relative = path.relative(root, file);
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || !(await stat(file)).isFile()) throw new Error("上传文件不属于当前任务");
        uploadJournal ??= new Store({name:"youtube-drama-browser-uploads",defaults:{uploads:{}}});
        const key = `${request.taskId}:${upload.uploadKey}`;
        const previous = uploadJournal.get("uploads")[key];
        if (previous?.confirmed) return {videoId:previous.videoId};
        const checkpoint = (value: YoutubeUploadCheckpoint) =>
          uploadJournal!.set("uploads", { ...uploadJournal!.get("uploads"), [key]: value });
        if (previous) {
          return browserSessions.withUpload(request.accountId, assertActive, async (page, channelId) => {
            runtime.browserProgress(request.taskId, 100, "正在核对上次上传的视频");
            const result = await reconcileYoutubeUpload(page, channelId, previous.videoId, upload, assertActive,
              async message => { await assertActive(); runtime.browserProgress(request.taskId, 100, message); }, {checkpoint});
            checkpoint({ videoId: result.videoId, confirmed: true });
            return result;
          });
        }
        let transferStarted = false;
        try {
          return await browserSessions.withUpload(request.accountId, assertActive, (page, channelId) => uploadYoutubeInBrowser(page, {...upload,file}, {
            channelId,
            assertActive,
            onCleanupWarning: message => logger().warn(message),
            beforeFileTransfer: () => { transferStarted = true; },
            revalidateChannel: async () => {
              await assertActive();
              await verifyYoutubeStudioChannel(page, channelId);
            },
            progress: async (percent,message) => { await assertActive(); runtime.browserProgress(request.taskId,percent,message); },
            checkpoint,
          }));
        } catch (error) {
          // Once Studio may have received the file, a lost reply is not permission to resend.
          if (!transferStarted && error instanceof Error &&
              /page\.goto: (?:Timeout |net::ERR_(?:CONNECTION_|TIMED_OUT|NETWORK_CHANGED|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED))/i.test(error.message)) {
            throw new Error(`[BROWSER_NETWORK_ERROR] ${error.message}`, { cause: error });
          }
          throw error;
        }
      }
      if (request.action !== "rights") throw new Error("未知的浏览器操作");
      await browserSessions.withVideo(
        request.accountId,
        request.videoId!,
        assertActive,
        (page, active) => applyYoutubeBrowserRights(page, active, request.episodeTitle, request.contentIdMatching === true),
      );
      return { saved: true };
    },
    saveSettings: (settings: Partial<YoutubeSettings>) =>
      settingsStore().set("config", validateConfig({ ...config(), ...settings })),
    log: (line: string) => {
      const level = line.startsWith("[YouTube:ERROR]") ? "error" : line.startsWith("[YouTube:WARN]") ? "warn" : "info";
      logger()[level](line.replace(/(https?:\/\/\S*oauth\S*)\?\S+/gi, "$1?[redacted]"));
    },
  };
}

export const stopYoutubeRuntime = () => {
  googleLogins.clear();
  void browserSessions.close();
  void web.stop();
  runtime.dispose();
};
export const stopYoutubeService = async () => {
  googleLogins.clear();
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

export async function requestYoutubeData(route: string, body?: Json): Promise<Json> {
  const googleRoute = /^\/api\/browser-logins\/(start|status|confirm|channels|import|cancel)$/.exec(route);
  if (googleRoute) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("无效的 Google 登录请求");
    if (googleRoute[1] === "start") {
      const reuse = body.accountId;
      if (reuse !== undefined) {
        const data = await runtime.request<{accounts:{id:string;uploadMethod?:string}[]}>("/api/accounts");
        if (typeof reuse !== "string" || !data.accounts.some(account => account.id === reuse && account.uploadMethod === "browser")) throw new Error("请选择有效的浏览器登录");
      }
      const savedProfile=body.profileId??(reuse===undefined?Object.entries(browserCredentialsStore().get("logins")).sort((a,b)=>b[1].savedAt.localeCompare(a[1].savedAt))[0]?.[0]:undefined);
      if(savedProfile!==undefined&&(typeof savedProfile!=="string"||!browserCredentialsStore().get("logins")[savedProfile]))throw new Error("保存的 Google 登录不存在");
      const loginId = randomBytes(16).toString("hex");
      await browserSessions.startManual(loginId, reuse as string | undefined,savedProfile as string|undefined);
      googleLogins.add(loginId);
      return {loginId};
    }
    const loginId = body.loginId;
    if (typeof loginId !== "string" || !googleLogins.has(loginId)) throw new Error("登录会话已结束，请重新登录 Google");
    if (googleRoute[1] === "status") return browserSessions.manualStatus(loginId) as Json;
    if (googleRoute[1] === "confirm") return await browserSessions.confirmManual(loginId) as Json;
    if (googleRoute[1] === "cancel") {
      await browserSessions.cancel(loginId); googleLogins.delete(loginId); return {cancelled:true};
    }
    if (browserSessions.manualStatus(loginId).status !== "ready") throw new Error("请先完成 Google 登录并通过频道验证");
    if (googleRoute[1] === "channels") return await browserSessions.channels(loginId) as unknown as Json;
    const keys = body.channelKeys;
    if (!Array.isArray(keys) || !keys.length || keys.some(key => typeof key !== "string")) throw new Error("请至少选择一个频道");
    const data = await runtime.request<{accounts:{id:string;name:string;uploadMethod?:string}[]}>("/api/accounts");
    const result = await browserSessions.importChannels(loginId, keys as string[], async channel => {
      const existing = data.accounts.find(account => {const state=browserSessions.status(account.id);return account.uploadMethod==="browser"&&
        ((channel.channelId&&state.channelId===channel.channelId)||(state.profileId===channel.profileId&&state.channelKey===channel.channelKey));});
      if (existing) {
        const state = browserSessions.status(existing.id);
        if (state.busy && state.profileId !== channel.profileId) throw new Error(`频道“${channel.name}”正在执行任务，请稍后同步`);
        return existing.id;
      }
      let name = channel.name.slice(0,60);
      if (data.accounts.some(account => account.name === name)) name = `${channel.name.slice(0,30)} (${channel.channelId})`;
      const created = await runtime.request<{id:string;name:string}>("/api/accounts", {name,uploadMethod:"browser"});
      data.accounts.push({...created,uploadMethod:"browser"});
      return created.id;
    });
    googleLogins.delete(loginId);
    return result as unknown as Json;
  }
  const browserRoute =
    /^\/api\/accounts\/(default|[a-f0-9]{32})\/browser\/(check|start|save|cancel|forget|channels)$/.exec(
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
    if (action === "channels") return (await browserSessions.channels(id)) as unknown as Json;
    if (action === "save") {
      const channelKey = body && typeof body === "object" && !Array.isArray(body) ? body.channelKey : undefined;
      if (channelKey !== undefined && typeof channelKey !== "string") throw new Error("请选择有效频道");
      return (await browserSessions.save(id, channelKey as string | undefined)) as unknown as Json;
    }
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
  if (route === "/api/tasks" && body && typeof body === "object" && !Array.isArray(body) && body.uploadMethod === "browser") {
    if (typeof body.accountId !== "string") throw new Error("无效的 YouTube 账号");
    const browser = browserSessions.status(body.accountId);
    if (!browser.saved || browser.needsLogin || (!browser.channelId&&!browser.channelKey)) throw new Error("请先登录 Google 并同步频道");
    body = {...body,channelId:browser.channelId??"",...(browser.channelKey?{browserChannelKey:browser.channelKey}:{})};
  }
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
    browserLogins:Object.entries(browserCredentialsStore().get("logins")).map(([profileId,login])=>({profileId,googleAccount:login.googleAccount??"",channelName:login.channelName??"",savedAt:login.savedAt,needsLogin:Boolean(login.needsLogin)})).sort((a,b)=>b.savedAt.localeCompare(a.savedAt)),
    accounts: (data.accounts ?? []).map((account) => ({
      ...account,
      browser: browserSessions.status(account.id) as unknown as Json,
      ...(account.uploadMethod === "browser" ? {authorized:browserSessions.status(account.id).saved && !browserSessions.status(account.id).needsLogin} : {}),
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
  registerCollectionAccountHandlers("youtube-drama", (id, purpose) => browserSessions.collectionLoginTarget(id, purpose));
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
      browserExecutablePath:typeof value.browserExecutablePath==="string"?value.browserExecutablePath:config().browserExecutablePath,
      proxy: typeof value.proxy === "string" ? value.proxy : config().proxy,
      concurrency: value.concurrency ?? config().concurrency,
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
  ipcMain.handle("youtube-drama:config:select-browser",async(event)=>selectDirectory(event,{title:"选择本地 Chrome 或 Edge 程序",properties:["openFile"],
    ...(process.platform==="win32"?{filters:[{name:"浏览器程序",extensions:["exe"]}]}:{})}));
  ipcMain.handle("youtube-drama:browser:detect",()=>resolveYoutubeBrowserExecutable());
  ipcMain.handle("youtube-drama:browser:test",async(_event,file:string)=>{
    if(typeof file!=="string"||file.length>4096||file.includes("\0"))throw new Error("无效的浏览器路径");
    const result = await testYoutubeBrowserExecutable(file);
    if (!result.ok) logger().error(`本地浏览器测试失败：${result.message}`);
    return result;
  });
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
