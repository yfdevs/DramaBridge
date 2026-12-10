import { app, BrowserWindow, dialog } from "electron";
import { readFile } from "node:fs/promises";
import { PINDUODUO_LOCAL_SOURCE_KEY, preparePinduoduoSourceImport } from "./source-import";
import { registerPinduoduoScriptAiHandlers } from "./script-ai";
import { visitRepairWorks, refreshRepairPlayback, registerPinduoduoRepairHandlers } from "./repair";
import { trpcIpc as ipcMain } from "../../ipc";
import Store from "electron-store";
import { createValidatedStore } from "../../core/config-store";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupBaiduNetdiskPlayletAfterTaskSuccess,
  ensureBaiduNetdiskShareDownloaded,
  type BaiduNetdiskEnsureDownloadedRequest,
} from "../baidu-netdisk";
import {
  configureNativeChildWindow,
  directoryDefaultPath,
  ensureDirectories,
  findLatestFile,
  normalizePlatformRunDataDir,
  openExistingPath,
  openPathOrParent,
  platformWindowIconPath,
  playwrightBrowsersPath,
  resolveFromAppRoot,
  RuntimeController,
  selectDirectory,
} from "../shared";
import { configuredRpaBackend } from "../shared/configured-rpa-backend";
import { registerRpaTaskFiles } from "../shared/rpa-task-files";
import { PinduoduoBackend, type PinduoduoBackendAccount, type PublishCheckpoint } from "./backend";
import { configuredFeishuTables, readFeishuSettings } from "../../integrations/feishu";
import { createPinduoduoFullSources, type PinduoduoSourceCache } from "./source-table";
import { openAutomationDatabase } from "../../storage/database";
import { PinduoduoSourceCacheRepository } from "../../storage/pinduoduo-drama/source-cache";
import { pinduoduoFullSourceDefaults, type PinduoduoSourceSettings } from "../../../src/platforms/pinduoduo-drama/defaults";
type ListUploadRecordsFilter = { status?: string; limit?: number; offset?: number };
type RuntimeInstance = { id: string; name: string; launched: boolean; loginState: string; activeUrl?: string; uploadProgress?: import("@dramabridge/pinduoduo-drama-automation").PinduoduoUploadProgress };
import {
  assertGlobalDirectoriesConfigured,
  resolveGlobalPlatformDirectories,
} from "../../global-app-config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadRecordsWindowMode = "pinduoduo-drama-upload-records";
const uploadRecordsWindowTitle = "拼多多审核与上传状态";

type PinduoduoDramaRuntimeStatus = {
  uploadProgress?: import("@dramabridge/pinduoduo-drama-automation").PinduoduoUploadProgress;
  lastError?: string;
  platform: "pinduoduo-drama";
  running: boolean;
  loginState: "login-required" | "logged-in" | "unknown";
  activeUrl?: string;
  manageUrl: string;
  loginExpiredUrl: string;
  userDataDir: string;
  accountProfileName?: string;
  accountDir?: string;
  credentialStatePath?: string;
  logFilePath?: string;
  instances?: RuntimeInstance[];
  accountErrors?: Record<string, string>;
};

type PinduoduoDramaRuntime = {
  getStatus: () => PinduoduoDramaRuntimeStatus;
  stop: () => Promise<void>;
};

export type PinduoduoDramaConfig = PinduoduoSourceSettings & {
  accountProfileName: string;
  creatorName: string;
  browserExecutablePath: string;
  headless: string;
  runDataDir: string;
  logRetentionDays: string;
  taskPollIntervalMinutes: string;
  videoUploadTimeoutMinutes: string;
  localEpisodeVideoRoot: string;
  baiduNetdiskDownloadRetryAttempts: string;
};

export type PinduoduoDramaServiceStatus = PinduoduoDramaRuntimeStatus & {
  pid: number | null;
};

type PinduoduoDramaConfigResult = {
  config: PinduoduoDramaConfig;
  path: string;
  storagePaths: PinduoduoDramaStoragePaths;
  restartRequired: boolean;
};

type PinduoduoDramaStoragePaths = {
  runDataDir: string;
  accountDir: string;
  userDataDir: string;
  credentialStatePath: string;
  logDir: string;
  logFilePath: string;
};

type PinduoduoDramaStore = {
  selectedAccountIds: string[];
  config: Partial<PinduoduoDramaConfig> & Record<string, string | undefined>;
};

function defaultPinduoduoBrowserExecutablePath() {
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe") : "",
    process.env.PROGRAMFILES ? path.join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe") : "",
    process.env["PROGRAMFILES(X86)"] ? path.join(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe") : "",
  ];
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? "";
}

const defaultPinduoduoDramaConfig: PinduoduoDramaConfig = {
  ...pinduoduoFullSourceDefaults,
  accountProfileName: "default",
  creatorName: "",
  browserExecutablePath: defaultPinduoduoBrowserExecutablePath(),
  headless: "false",
  runDataDir: ".drama-runs/pinduoduo-drama",
  logRetentionDays: "3",
  taskPollIntervalMinutes: "120",
  videoUploadTimeoutMinutes: "60",
  localEpisodeVideoRoot: "",
  baiduNetdiskDownloadRetryAttempts: "3",
};

const runtimeController = new RuntimeController<PinduoduoDramaRuntime>();
let store: Store<PinduoduoDramaStore> | null = null;
let backendSession: PinduoduoBackend | undefined;
let reportStore: Store<{ reports: Record<string, PublishCheckpoint> }> | undefined;
let sourceCacheRepository: PinduoduoSourceCacheRepository | undefined;
let fullSource: { settings: string; table: ReturnType<typeof createPinduoduoFullSources> } | undefined;
let localSourceSnapshot: PinduoduoSourceCache | null | undefined;
function localResourceSource() {
  sourceCacheRepository ??= new PinduoduoSourceCacheRepository(openAutomationDatabase().database);
  if (localSourceSnapshot === undefined) localSourceSnapshot = sourceCacheRepository.load(PINDUODUO_LOCAL_SOURCE_KEY) ?? null;
  return localSourceSnapshot ?? undefined;
}
function fullResourceSource() {
  // Rebuild on credential changes; every account shares the same in-flight read and index.
  const config = readConfig();
  const settings = JSON.stringify([readFeishuSettings(), config.sourceCacheDays]);
  if (fullSource?.settings !== settings) {
    sourceCacheRepository ??= new PinduoduoSourceCacheRepository(openAutomationDatabase().database);
    const table = createPinduoduoFullSources(
      { read: (...args) => configuredFeishuTables().read(...args) }, {
        ttlMs: Number(config.sourceCacheDays) * 86_400_000,
        load: key => sourceCacheRepository!.load(key),
        save: snapshot => sourceCacheRepository!.save(snapshot),
      }, localResourceSource);
    fullSource = { settings, table };
  }
  return fullSource.table;
}
let uploadRecordsWindow: BrowserWindow | null = null;

function openUploadRecordsWindow() {
  if (uploadRecordsWindow && !uploadRecordsWindow.isDestroyed()) {
    uploadRecordsWindow.show();
    uploadRecordsWindow.focus();
    return;
  }

  const nextWindow = new BrowserWindow({
    width: 1080,
    height: 720,
    minWidth: 860,
    minHeight: 560,
    show: false,
    title: uploadRecordsWindowTitle,
    icon: platformWindowIconPath("pdd.png"),
    autoHideMenuBar: true,
    backgroundColor: "#fafafa",
    webPreferences: {
      preload: path.join(__dirname, "preload.mjs"),
      sandbox: false,
    },
  });
  uploadRecordsWindow = nextWindow;
  configureNativeChildWindow(nextWindow, uploadRecordsWindowTitle);
  nextWindow.once("ready-to-show", () => nextWindow.show());
  nextWindow.on("closed", () => {
    if (uploadRecordsWindow === nextWindow) uploadRecordsWindow = null;
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    const url = new URL(devServerUrl);
    url.searchParams.set("window", uploadRecordsWindowMode);
    void nextWindow.loadURL(url.toString());
  } else {
    void nextWindow.loadFile(
      path.join(process.env.APP_ROOT ?? path.join(__dirname, "..", ".."), "dist", "index.html"),
      { query: { window: uploadRecordsWindowMode } },
    );
  }
}

function getUploadRecordsRepository() {
  if (backendSession) return backendSession;
  reportStore ??= createValidatedStore({ name: "pinduoduo-drama-backend-reports", defaults: { reports: {} } });
  return new PinduoduoBackend(configuredRpaBackend(), { load: () => reportStore!.get("reports"), save: reports => reportStore!.set("reports", reports) },
    { read: () => localResourceSource() ? Promise.resolve(new Map(localResourceSource()!.entries)) : fullResourceSource().read(), resolve: title => fullResourceSource().resolve(title) });
}

export function getPinduoduoDramaBrowserInstanceCount() {
  return runtimeController.current?.getStatus().instances?.filter(item => item.launched).length ?? 0;
}

export function getPinduoduoDramaRunningPlatformCount() {
  return runtimeController.current?.getStatus().running ? 1 : 0;
}

export function getPinduoduoDramaPlatformRuntimeSummary() {
  const runtimeStatus = runtimeController.current?.getStatus();
  const running = Boolean(runtimeStatus?.running);
  const paths = storagePaths();

  return {
    platform: "pinduoduo-drama" as const,
    running,
    startedAt: runtimeController.startedAt,
    browserInstanceCount: runtimeStatus?.instances?.filter(item => item.launched).length ?? 0,
    browserInstances: (runtimeStatus?.instances ?? []).filter(item => item.launched).map(item => ({
      id: item.id, label: item.name, loginState: item.loginState as "unknown" | "logged-in" | "login-required", activeUrl: item.activeUrl,
    })),
    logDir: paths.logDir,
  };
}

export function openPinduoduoDramaLogDir() {
  const paths = storagePaths();
  ensureDirectories([paths.logDir]);
  return openExistingPath(paths.logDir);
}

function getStore() {
  if (!store) {
    store = createValidatedStore<PinduoduoDramaStore>({
      name: "pinduoduo-drama-config",
      defaults: {
        selectedAccountIds: [],
        config: defaultPinduoduoDramaConfig,
      },
    });
  }

  return store;
}

function normalizePositiveInteger(value: string | undefined, fallback: string, min: number) {
  const nextValue = value?.trim();
  if (!nextValue) {
    return fallback;
  }

  const numericValue = Number.parseInt(nextValue, 10);
  if (!Number.isFinite(numericValue) || numericValue < min) {
    if (numericValue === 0) {
      return "0";
    }
    return fallback;
  }

  return String(numericValue);
}

function normalizeConfig(
  config: Partial<PinduoduoDramaConfig> & Record<string, string | undefined>,
): PinduoduoDramaConfig {
  return {
    sourceCacheDays: normalizePositiveInteger(config.sourceCacheDays, pinduoduoFullSourceDefaults.sourceCacheDays, 1),
    accountProfileName:
      config.accountProfileName?.trim() || defaultPinduoduoDramaConfig.accountProfileName,
    creatorName: config.creatorName?.trim() || defaultPinduoduoDramaConfig.creatorName,
    browserExecutablePath:
      config.browserExecutablePath?.trim() ?? defaultPinduoduoDramaConfig.browserExecutablePath,
    headless: config.headless ?? defaultPinduoduoDramaConfig.headless,
    runDataDir:
      !config.runDataDir || config.runDataDir === ".drama-runs"
        ? defaultPinduoduoDramaConfig.runDataDir
        : config.runDataDir,
    logRetentionDays: config.logRetentionDays ?? defaultPinduoduoDramaConfig.logRetentionDays,
    taskPollIntervalMinutes: normalizePositiveInteger(
      config.taskPollIntervalMinutes,
      defaultPinduoduoDramaConfig.taskPollIntervalMinutes,
      1,
    ),
    videoUploadTimeoutMinutes: normalizePositiveInteger(
      config.videoUploadTimeoutMinutes,
      defaultPinduoduoDramaConfig.videoUploadTimeoutMinutes,
      1,
    ),
    localEpisodeVideoRoot:
      config.localEpisodeVideoRoot ?? defaultPinduoduoDramaConfig.localEpisodeVideoRoot,
    baiduNetdiskDownloadRetryAttempts: normalizePositiveInteger(
      config.baiduNetdiskDownloadRetryAttempts,
      defaultPinduoduoDramaConfig.baiduNetdiskDownloadRetryAttempts,
      0,
    ),
  };
}

function readConfig(): PinduoduoDramaConfig {
  const config = normalizeConfig(getStore().get("config"));
  const directories = resolveGlobalPlatformDirectories("pinduoduo-drama", {
    runDataDir: config.runDataDir,
    localMaterialRoot: config.localEpisodeVideoRoot,
  });
  return {
    ...config,
    runDataDir: directories.runDataDir,
    localEpisodeVideoRoot: directories.localMaterialRoot,
  };
}

function writeConfig(config: PinduoduoDramaConfig) {
  getStore().set("config", config);
}

function configPath() {
  return getStore().path;
}

function pinduoduoDramaRunDataDir(config = readConfig()) {
  return resolveFromAppRoot(config.runDataDir);
}

function encodedAccountProfileName(config = readConfig()) {
  return encodeURIComponent(config.accountProfileName.trim() || "default");
}

function pinduoduoDramaAccountDir(config = readConfig()) {
  return path.join(
    pinduoduoDramaRunDataDir(config),
    "auth",
    "accounts",
    encodedAccountProfileName(config),
  );
}

function pinduoduoDramaUserDataDir(config = readConfig()) {
  return path.join(pinduoduoDramaAccountDir(config), "chromium-profile");
}

function pinduoduoDramaCredentialStatePath(config = readConfig()) {
  return path.join(pinduoduoDramaAccountDir(config), "storage-state.json");
}

function pinduoduoDramaLogDir(config = readConfig()) {
  return path.join(pinduoduoDramaRunDataDir(config), "logs");
}

function formatDateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function pinduoduoDramaLogFile(config = readConfig()) {
  return path.join(pinduoduoDramaLogDir(config), `app-${formatDateKey()}.json`);
}

function storagePaths(config = readConfig()): PinduoduoDramaStoragePaths {
  return {
    runDataDir: pinduoduoDramaRunDataDir(config),
    accountDir: pinduoduoDramaAccountDir(config),
    userDataDir: pinduoduoDramaUserDataDir(config),
    credentialStatePath: pinduoduoDramaCredentialStatePath(config),
    logDir: pinduoduoDramaLogDir(config),
    logFilePath: pinduoduoDramaLogFile(config),
  };
}

function ensureStorageDirectories(paths = storagePaths()) {
  ensureDirectories([paths.runDataDir, paths.accountDir, paths.userDataDir, paths.logDir]);
}

function findLatestLogPath(paths = storagePaths()) {
  return findLatestFile(
    paths.logDir,
    (fileName) => /^app(?:-.+)?-\d{4}-\d{2}-\d{2}\.(?:log|jsonl)$/i.test(fileName),
  );
}

async function defaultStoppedStatus(): Promise<PinduoduoDramaServiceStatus> {
  const config = readConfig();
  const paths = storagePaths(config);
  return {
    platform: "pinduoduo-drama",
    running: false,
    loginState: "unknown",
    manageUrl: "https://mcn.pinduoduo.com/home/shortplayManage",
    loginExpiredUrl: "https://mcn.pinduoduo.com/register",
    userDataDir: paths.userDataDir,
    accountProfileName: config.accountProfileName,
    accountDir: paths.accountDir,
    credentialStatePath: paths.credentialStatePath,
    logFilePath: paths.logFilePath,
    pid: null,
  };
}

async function status(): Promise<PinduoduoDramaServiceStatus> {
  const runtime = runtimeController.current;
  if (!runtime) return defaultStoppedStatus();

  const runtimeStatus = runtime.getStatus();
  if (!runtimeStatus.running) {
    await runtimeController.stop();
    return defaultStoppedStatus();
  }

  return {
    ...runtimeStatus,
    pid: process.pid,
  };
}

async function startRuntime(selectedAccountIds: unknown): Promise<PinduoduoDramaRuntime> {
  if (!Array.isArray(selectedAccountIds) || !selectedAccountIds.length || selectedAccountIds.some(id => typeof id !== "string" || !id.trim())) {
    throw new Error("请勾选需要启动的拼多多账号");
  }
  process.env.PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsersPath();
  const config = readConfig();
  const cloud = getUploadRecordsRepository();

  const sessions: Array<{ account: PinduoduoBackendAccount; runtime: PinduoduoDramaRuntime }> = [];
  const errors: Record<string, string> = {};
  try {
    await cloud.prepare();
    const available = await cloud.accounts();
    const accounts = available.filter(account => selectedAccountIds.includes(account.phone));
    if (accounts.length !== new Set(selectedAccountIds).size) throw new Error("账号已变更，请刷新账号列表后重新勾选");
    backendSession = cloud;
    const { startPinduoduoDramaRuntime } = await import("@dramabridge/pinduoduo-drama-automation");
    await Promise.all(accounts.map(async account => {
      try {
        // Stable phone identity keeps each account's login directory separate.
        const paths = storagePaths({ ...config, accountProfileName: account.phone });
        ensureStorageDirectories(paths);
        const runtime = await startPinduoduoDramaRuntime({
          accountProfileName: account.name,
          accountPhone: account.phone,
          accountDir: paths.accountDir,
          userDataDir: paths.userDataDir,
          credentialStatePath: paths.credentialStatePath,
          logFilePath: paths.logFilePath,
          logRetentionDays: Math.max(1, Number.parseInt(config.logRetentionDays, 10) || 3),
          uploadRecords: cloud.forAccount(account),
          shouldRun: () => cloud.available(account),
          ensureBaiduNetdiskResource: (request: BaiduNetdiskEnsureDownloadedRequest) => ensureBaiduNetdiskShareDownloaded({ ...request, requesterPlatform: "pinduoduo-drama" }),
          cleanupBaiduNetdiskResourceAfterTaskSuccess: cleanupBaiduNetdiskPlayletAfterTaskSuccess,
          config: {
            creatorName: account.creatorName,
            browser: { executablePath: config.browserExecutablePath || undefined, headless: config.headless === "true" },
            taskPollIntervalMinutes: config.taskPollIntervalMinutes,
            video: {
              baiduNetdiskDownloadRetryAttempts: config.baiduNetdiskDownloadRetryAttempts,
              localEpisodeVideoRoot: config.localEpisodeVideoRoot,
              videoUploadTimeoutMinutes: config.videoUploadTimeoutMinutes,
            },
          },
        });
        sessions.push({ account, runtime });
      } catch (error) {
        errors[account.name] = error instanceof Error ? error.message : String(error);
      }
    }));
    if (!sessions.length) throw new Error(Object.values(errors).join("；"));
    getStore().set("selectedAccountIds", sessions.map(({ account }) => account.phone));
    return {
      getStatus() {
        const first = sessions[0]!.runtime.getStatus();
        const instances = sessions.map(({ account, runtime }) => {
          const state = runtime.getStatus();
          return { id: account.phone, name: `${account.name} · ${account.creatorName}`, launched: state.running, loginState: state.loginState, activeUrl: state.activeUrl, uploadProgress: state.uploadProgress };
        });
        const accountErrors = { ...errors };
        for (const session of sessions) {
          const error = session.runtime.getStatus().lastError;
          if (error) accountErrors[session.account.name] = error;
        }
        return { ...first, running: instances.some(item => item.launched), instances, accountErrors };
      },
      async stop() {
        try {
          const results = await Promise.allSettled(sessions.map(async ({ runtime }) => {
            await runtime.stop();
          }));
          const failed = results.find(result => result.status === "rejected");
          if (failed?.status === "rejected") throw failed.reason;
        } finally {
          backendSession = undefined;
        }
      },
    };
  } catch (error) {
    await Promise.allSettled(sessions.map(item => item.runtime.stop()));
    backendSession = undefined;
    throw error;
  }
}

export function registerPinduoduoDramaPlatformHandlers() {
  registerPinduoduoRepairHandlers({
    outputRoot: () => storagePaths().runDataDir,
  });
  ipcMain.handle("pinduoduo-drama:source:import-csv", async (event) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const options = { title: "导入拼多多全集链接", filters: [{ name: "CSV 表格", extensions: ["csv"] }], properties: ["openFile", "multiSelections"] as Array<"openFile" | "multiSelections"> };
    const selected = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options));
    if (selected.canceled || !selected.filePaths.length) return null;
    const files = await Promise.all(selected.filePaths.map(async file => ({ name: path.basename(file), text: await readFile(file, "utf8") })));
    const result = await preparePinduoduoSourceImport(files, localResourceSource());
    sourceCacheRepository!.save(result.snapshot);
    localSourceSnapshot = result.snapshot;
    const { snapshot: _snapshot, ...summary } = result;
    return summary;
  });
  ipcMain.handle("pinduoduo-drama:source:refresh", async () => ({ count: (await fullResourceSource().read(true)).size }));
  ipcMain.handle("pinduoduo-drama:source:repair-tasks", async () => {
    if (runtimeController.running || runtimeController.startingPromise) throw new Error("请先停止拼多多服务，再批量补齐已有任务");
    await getUploadRecordsRepository().repairResources();
    return { ok: true };
  });
  registerPinduoduoScriptAiHandlers(() => {
    const config = readConfig();
    return { materialRoot: config.localEpisodeVideoRoot, outputRoot: config.runDataDir ? path.join(config.runDataDir, "script-ai-output") : "" };
  }, (fields, signal) => refreshRepairPlayback(fields, signal, phone => {
    const config = readConfig();
    return { userDataDir: storagePaths({ ...config, accountProfileName: phone }).userDataDir,
      config: { browser: { executablePath: config.browserExecutablePath || undefined, headless: config.headless === "true" } } };
  }), async (ids, signal, visit, progress) => {
    const all = await getUploadRecordsRepository().accounts();
    const accounts = all.filter(account => ids.includes(account.phone));
    if (!accounts.length || accounts.length !== new Set(ids).size) throw new Error("账号列表已变更，请重新选择改剧账号");
    const config = readConfig();
    for (const account of accounts) {
      signal.throwIfAborted();
      const paths = storagePaths({ ...config, accountProfileName: account.phone });
      let finished = false;
      progress(`正在获取 ${account.name || account.phone} 的问题剧集`);
      await visitRepairWorks({ accountPhone: account.phone, accountProfileName: account.name,
        userDataDir: paths.userDataDir, credentialStatePath: paths.credentialStatePath,
        config: { creatorName: account.creatorName, browser: { executablePath: config.browserExecutablePath || undefined, headless: config.headless === "true" } },
      }, signal, async (video, refresh) => {
        finished = await visit(video, refresh, account.name || account.phone);
        return finished;
      }, message => progress(`${account.name || account.phone} · ${message}`));
      if (finished) return;
    }
  });
  registerRpaTaskFiles("pinduoduo-drama:tasks", configuredRpaBackend, "/pinduoduoDramaRpa/accountTask");
  ipcMain.handle("pinduoduo-drama:accounts:all", () => configuredRpaBackend().request("/pinduoduoDramaRpa/account/list", {}));
  ipcMain.handle("pinduoduo-drama:accounts:save", (_event, input: unknown) => configuredRpaBackend().request("/pinduoduoDramaRpa/account/save", input));
  ipcMain.handle("pinduoduo-drama:tasks:page", (_event, input: unknown) => configuredRpaBackend().request("/pinduoduoDramaRpa/accountTask/page", input));
  ipcMain.handle("pinduoduo-drama:tasks:update-status", (_event, input: unknown) => configuredRpaBackend().request("/pinduoduoDramaRpa/accountTask/updateStatus", input));
  ipcMain.handle("pinduoduo-drama:config:get", () => ({
    config: readConfig(),
    path: configPath(),
    storagePaths: storagePaths(),
    restartRequired: false,
  }));

  ipcMain.handle(
    "pinduoduo-drama:config:save",
    (_event, config: PinduoduoDramaConfig): PinduoduoDramaConfigResult => {
      const nextConfig = normalizeConfig(config);
      writeConfig(nextConfig);
      return {
        config: nextConfig,
        path: configPath(),
        storagePaths: storagePaths(nextConfig),
        restartRequired: runtimeController.running || runtimeController.startingPromise !== null,
      };
    },
  );

  ipcMain.handle(
    "pinduoduo-drama:config:test-browser-path",
    async (_event, executablePath: string) => {
      const { testPinduoduoBrowserExecutable } = await import("@dramabridge/pinduoduo-drama-automation");
      return testPinduoduoBrowserExecutable(executablePath);
    },
  );

  ipcMain.handle(
    "pinduoduo-drama:config:select-run-data-dir",
    async (event, currentPath?: string) => {
      const selectedPath = await selectDirectory(event, {
        title: "选择拼多多短剧运行数据目录",
        defaultPath: directoryDefaultPath(currentPath, app.getPath("documents")),
        properties: ["openDirectory", "createDirectory"],
      });

      return normalizePlatformRunDataDir(selectedPath, "pinduoduo-drama");
    },
  );

  ipcMain.handle(
    "pinduoduo-drama:config:select-local-episode-video-root",
    async (event, currentPath?: string) => {
      return selectDirectory(event, {
        title: "选择拼多多剧集视频根目录",
        defaultPath: directoryDefaultPath(currentPath, app.getPath("videos")),
        properties: ["openDirectory", "createDirectory"],
      });
    },
  );

  ipcMain.handle(
    "pinduoduo-drama:config:open-storage-path",
    async (_event, key: keyof PinduoduoDramaStoragePaths | "configFilePath" | "latestLog") => {
      const paths = storagePaths();
      ensureStorageDirectories(paths);

      if (key === "configFilePath") {
        return openPathOrParent(configPath());
      }

      if (key === "latestLog") {
        return openExistingPath(findLatestLogPath(paths));
      }

      if (key === "credentialStatePath" || key === "logFilePath") {
        return openPathOrParent(paths[key]);
      }

      return openExistingPath(paths[key]);
    },
  );

  ipcMain.handle("pinduoduo-drama:service:status", async () => ({ ...await status(), serviceAction: runtimeController.pendingAction }));

  ipcMain.handle("pinduoduo-drama:accounts:list", async () => {
    const accounts = await getUploadRecordsRepository().accounts();
    return {
      accounts: accounts.map(account => ({ accountId: account.phone, accountName: account.name, loginAccount: account.creatorName, status: "ON" })),
      selectedAccountIds: getStore().get("selectedAccountIds", []).filter(id => accounts.some(account => account.phone === id)),
    };
  });

  ipcMain.handle("pinduoduo-drama:service:start", async (_event, selectedAccountIds: unknown) => {
    assertGlobalDirectoriesConfigured();
    const factory = () => startRuntime(selectedAccountIds);
    if (runtimeController.current && !runtimeController.current.getStatus().running) {
      await runtimeController.replace(factory);
    } else {
      await runtimeController.start(factory);
    }
    return status();
  });

  ipcMain.handle("pinduoduo-drama:service:stop", async () => {
    await runtimeController.stop();
    return status();
  });

  ipcMain.handle(
    "pinduoduo-drama:upload-records:list",
    async (_event, filter?: ListUploadRecordsFilter) => {
      const records = await getUploadRecordsRepository().list();
      const statuses = filter?.status?.split(",");
      const selected = records.filter(record => !statuses || statuses.includes(record.status));
      const limit = Math.min(500, Math.max(1, Number(filter?.limit) || 200));
      const offset = Math.max(0, Number(filter?.offset) || 0);
      return {
        records: selected.slice(offset, offset + limit), total: selected.length,
        summary: {
          total: records.length,
          pending: records.filter(record => ["PENDING", "READY"].includes(record.status)).length,
          uploading: records.filter(record => ["DOWNLOADING", "UPLOADING"].includes(record.status)).length,
          uploaded: records.filter(record => record.status === "UPLOADED").length,
          failed: records.filter(record => ["FAILED", "REJECTED", "CONFIRM_REQUIRED"].includes(record.status)).length,
        },
      };
    },
  );

  ipcMain.handle("pinduoduo-drama:upload-records:window:open", () => {
    openUploadRecordsWindow();
  });
  ipcMain.handle("pinduoduo-drama:upload-records:confirm-publication", async (_event, account: string, id: number | undefined, published: boolean, accountTaskId?: number) => {
    const taskKey = accountTaskId ?? id;
    if (typeof account !== "string" || !account.trim() || !Number.isSafeInteger(taskKey) || taskKey! <= 0 || typeof published !== "boolean") throw new Error("无效的发布确认参数");
    await getUploadRecordsRepository().confirmPublication(account, id, published, accountTaskId);
  });

  ipcMain.handle("pinduoduo-drama:upload-records:retry-failed", async () => ({
    reset: await getUploadRecordsRepository().resetFailed(),
  }));

  ipcMain.handle(
    "pinduoduo-drama:upload-records:retry-one",
    async (_event, platformApplyId: number | undefined, accountName: string, accountTaskId?: number) => {
      const taskKey = accountTaskId ?? platformApplyId;
      if (!Number.isSafeInteger(taskKey) || taskKey! <= 0) {
        throw new Error("无效的拼多多短剧记录 ID");
      }

      if (typeof accountName !== "string" || !accountName.trim()) throw new Error("请选择需要重试的账号任务");
      return { reset: await getUploadRecordsRepository().resetFailed(accountName, platformApplyId, accountTaskId) };
    },
  );
}

export function stopPinduoduoDramaPlatformRuntime() {
  runtimeController.stopInBackground();
}

export async function stopPinduoduoDramaPlatformService() {
  await runtimeController.stop();
}
