import { RepairLog } from "./repair-log";
import { RepairScheduler } from "./repair-scheduler";
import { RepairWorker } from "./repair-worker";
import { accountRunPaths, runPaths } from "@dramabridge/file-utils";
import { createHash } from "node:crypto";
import { handleUploadIssue } from "./upload-issues";
import { registerPinduoduoCollection } from "./collection";
import { registerCollectionAccountHandlers } from "../shared/collection-accounts";
import { pinduoduoBrowserLaunchOptions } from "../../../packages/pinduoduo-drama-automation/src/shared/browser-options";
import { loginToCollectionAccount } from "../shared/collection-login";
import type { CollectionLoginState } from "../../../src/platforms/shared/collection-accounts";
import { collectionLoginStatus } from "../shared/collection-login-status";
import { logMain } from "../../main-logger";
import { app, BrowserWindow, dialog } from "electron";
import { mkdir, readFile } from "node:fs/promises";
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
  getExternalBaiduNetdiskDownloadRecord,
  ensureBaiduNetdiskShareDownloaded,
  type BaiduNetdiskEnsureDownloadedRequest,
} from "../baidu-netdisk";
import {
  configureNativeChildWindow,
  directoryDefaultPath,
  ensureDirectories,
  normalizePlatformRunDataDir,
  openExistingPath,
  openStoragePath,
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
import { PinduoduoCoverSource } from "./cover-source";
import { generateRepairCover } from "./cover-generation";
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
  repairWorkerRoot: string;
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
const coverSource = new PinduoduoCoverSource({ read: (...args) => configuredFeishuTables().read(...args) });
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
        repairWorkerRoot: "",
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

function storagePaths(config = readConfig()): PinduoduoDramaStoragePaths {
  return accountRunPaths(pinduoduoDramaRunDataDir(config), config.accountProfileName);
}

function ensureStorageDirectories(paths = storagePaths()) {
  ensureDirectories([paths.runDataDir, paths.accountDir, paths.userDataDir, paths.logDir]);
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
            browser: pddBrowserConfig(config),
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

function repairAccountKey(account: PinduoduoBackendAccount) {
  return createHash("sha256").update(JSON.stringify([account.id,account.phone,account.creatorName])).digest("hex");
}

async function repairDirectories(){
  const config=readConfig();
  if(!config.runDataDir)throw Error("请先配置拼多多运行目录");
  const runDataDir=pinduoduoDramaRunDataDir(config);
  const repairsDir=path.join(runDataDir,"repairs");
  await mkdir(repairsDir,{recursive:true});
  return {runDataDir,repairsDir};
}

function pddBrowserConfig(config: PinduoduoDramaConfig) {
  return {
    executablePath: config.browserExecutablePath.trim() || undefined,
    headless: config.headless === "true",
  };
}

function pddLoginTarget(id: string) {
  const config = readConfig();
  return {
    ...storagePaths({ ...config, accountProfileName: id }),
    browser: pinduoduoBrowserLaunchOptions({ ...pddBrowserConfig(config), headless: false }),
  };
}

// Poll local browser pages without fetching the backend account list on every tick.
const repairLoginStates = new Map<string, CollectionLoginState>();
// Only an explicit account check may clear a confirmed expired session.
const repairLoginBlocked = new Map<string, CollectionLoginState>();
let repairAccountCache: { accounts: PinduoduoBackendAccount[]; expires: number } | undefined;

async function readRepairAccounts(statusOnly: boolean) {
  const config = readConfig();
  if (!statusOnly || !repairAccountCache || Date.now() >= repairAccountCache.expires) {
    const accounts = await getUploadRecordsRepository().accounts();
    repairAccountCache = { accounts, expires: Date.now() + 60_000 };
  }
  return Promise.all(repairAccountCache.accounts.map(async account => {
    const target = storagePaths({ ...config, accountProfileName: account.phone });
    repairBrowserDirectories.set(repairAccountKey(account), target.userDataDir);
    const key = target.userDataDir;
    const status = await collectionLoginStatus("pinduoduo-drama", account.phone, () => target, repairLoginStates.get(key));
    const accountKey = repairAccountKey(account);
    if (["login-required", "verification-required", "not-logged-in"].includes(status.state))
      repairLoginBlocked.set(accountKey, status.state);
    if (status.state === "not-logged-in") repairLoginStates.delete(key);
    else if (status.state !== "unknown") repairLoginStates.set(key, status.state);
    return {
      accountKey: repairAccountKey(account),
      name: account.name,
      creatorName: account.creatorName,
      phone: account.phone.replace(/^(\d{3})\d{4}/, "$1****"),
      state: repairLoginBlocked.get(accountKey) ?? status.state,
      loginExpired: repairLoginBlocked.get(accountKey) === "login-required",
      active: status.active,
    };
  }));
}

type RepairCommand = Record<string,unknown> & {action:string};
let windowStore: Store<{ hiddenByAccount: Record<string, boolean> }>;
const repairBrowserDirectories = new Map<string, string>();
let lastRepairAccountKey: string | undefined;
function repairWindowStore() {
  return windowStore ??= createValidatedStore<{ hiddenByAccount: Record<string, boolean> }>({ name: "pinduoduo-repair-windows", defaults: { hiddenByAccount: {} } });
}
async function repairBrowserState(accountKey: string) {
  const { profilePinduoduoBrowser: profileBrowser, pinduoduoBrowserIsHidden: browserIsHidden } = await import("@dramabridge/pinduoduo-drama-automation");
  const directory = repairBrowserDirectories.get(accountKey);
  const browser = directory ? profileBrowser(directory) : undefined;
  return { supported: process.platform === "win32", running: !!browser, headless: !!browser && browser.headless,
    visible: browser ? !browser.headless && !browserIsHidden(browser.context) : !(repairWindowStore().get("hiddenByAccount")[accountKey] ?? readConfig().headless === "true") };
}
async function controlRepairBrowser(request: RepairCommand) {
  if (typeof request.accountKey !== "string" || !/^[a-f0-9]{64}$/.test(request.accountKey)) throw Error("请选择有效的改剧账号");
  if (request.visible === undefined && repairBrowserDirectories.has(request.accountKey)) return { accountKey: request.accountKey, ...await repairBrowserState(request.accountKey) };
  const account = (await getUploadRecordsRepository().accounts()).find(item => repairAccountKey(item) === request.accountKey);
  if (!account) throw Error("账号配置已变化，请刷新改剧账号");
  const directory = storagePaths({ ...readConfig(), accountProfileName: account.phone }).userDataDir;
  repairBrowserDirectories.set(request.accountKey, directory);
  if (request.visible !== undefined) {
    const { profilePinduoduoBrowser: profileBrowser, setPinduoduoBrowserVisibility: setBrowserVisibility } = await import("@dramabridge/pinduoduo-drama-automation");
    if (typeof request.visible !== "boolean") throw Error("visible 必须为 true 或 false");
    if (process.platform !== "win32") throw Error("浏览器窗口显示/隐藏目前仅支持 Windows");
    const browser = profileBrowser(directory);
    if (browser?.headless) throw Error("此实例以真正的无头模式启动，请停止该实例后再启动改剧服务，不能在任务中途重启浏览器");
    if (browser) {
      await setBrowserVisibility(browser.context, directory, request.visible);
      if (request.visible) {
        const pages = browser.context.pages().filter(page => !page.isClosed());
        await pages[pages.length - 1]?.bringToFront().catch(() => undefined);
      }
    }
    const hidden = repairWindowStore().get("hiddenByAccount");
    repairWindowStore().set("hiddenByAccount", { ...hidden, [request.accountKey]: !request.visible });
  }
  return { accountKey: request.accountKey, ...await repairBrowserState(request.accountKey) };
}
function repairLogConfig() {
  const config = readConfig();
  if (!config.runDataDir) throw Error("请先配置拼多多运行目录");
  const platformDir = runPaths(pinduoduoDramaRunDataDir(config)).logDir;
  return { dir: path.join(platformDir, "repair"), platformDir,
    days: Number.parseInt(config.logRetentionDays, 10) || 3 };
}
const repairLog = new RepairLog(repairLogConfig, () => logMain("warn", "无法写入拼多多改剧日志，请检查运行目录和磁盘空间"));
const repairScheduler = new RepairScheduler();
let lastScan = new Map<string, string>();
let heartbeat = 0;
let workerCommand: RepairCommand | undefined;

function sameRepairTask(a: Record<string, unknown>, b: Record<string, unknown>) {
  return a.accountKey === b.accountKey && a.uid === b.uid && a.topic === b.topic;
}

async function closeIdleRepairBrowsers() {
  const { closeIdlePinduoduoBrowsers } = await import("@dramabridge/pinduoduo-drama-automation");
  await closeIdlePinduoduoBrowsers();
}

const repairWorker = new RepairWorker({
  save: root => getStore().set("repairWorkerRoot", root),
  prepare: async () => (await repairDirectories()).repairsDir,
  blocked: () => repairScheduler.writing,
  onWait: (event, elapsedMs) => repairLog.background(() => repairLog.write(event, {
    elapsedMs, action: workerCommand?.action, topic: workerCommand?.topic, accountKey: workerCommand?.accountKey,
  })),
  closeIdle: closeIdleRepairBrowsers,
  log: (message, error) => {
    if (error) repairLog.failure(message, error, repairServiceStatus());
    else repairLog.write(message, repairServiceStatus());
    logMain(error ? "error" : "info", message, error);
  },
  async process(root) {
    if ((await repairDirectories()).repairsDir !== root) throw Error("运行目录已变更，请重新启动改剧服务");
    await readRepairAccounts(true);
    const { processRepairQueue } = await import("@dramabridge/pinduoduo-drama-automation");
    await repairLog.background(() => repairScheduler.background(interrupted => processRepairQueue(root, async command => {
      workerCommand = command;
      try { return await repairLog.run("后台", command, () => executeRepair(command, undefined, root)); }
      finally { workerCommand = undefined; }
    }, () => !repairWorker.running || interrupted(), key => !repairLoginBlocked.has(key), rows => {
      const refresh = Date.now() - heartbeat >= 300_000;
      if (refresh) {
        heartbeat = Date.now();
        repairLog.write("后台队列巡检", { ...repairServiceStatus(), count: rows.length });
      }
      const current = new Map<string, string>();
      for (const row of rows) {
        const key = row.accountKey + "/" + row.topic;
        const blocked = repairLoginBlocked.get(row.accountKey) ?? (row.coverRepair?.stage === "title_rejected" ? "剧名需修改" : undefined);
        const data = { accountKey: row.accountKey, topic: row.topic, title: row.title, blocked,
          ...row.batch, phase: row.rebuild?.phase, recoveryState: row.recoveryState, recoveryNote: row.recoveryNote,
          coverNote: row.coverNote, dramaAuditReason: row.dramaAuditReason,
          stage: [...new Set(row.episodes.map(ep => ep.stage))].join(",") };
        const state = JSON.stringify(data);
        current.set(key, state);
        if (lastScan.get(key) !== state || (refresh && row.coverRepair?.stage !== "title_rejected" && (blocked || row.batch.hold)))
          repairLog.write("队列任务状态", data, blocked || row.batch.hold ? "warn" : "info");
      }
      lastScan = current;
    })));
  },
});

function initializeRepairWorker() {
  app.once("before-quit", () => { if (repairWorker.running || repairWorker.busy) repairLog.write("应用退出，停止本次改剧服务", repairServiceStatus()); repairScheduler.cancelPending(); repairWorker.quit(); });
  try {
    const saved = getStore().get("repairWorkerRoot");
    if (!saved) return;
    const config = readConfig();
    repairWorker.restore(saved, config.runDataDir ? path.join(pinduoduoDramaRunDataDir(config), "repairs") : "");
  } catch (error) {
    repairLog.failure("恢复拼多多改剧服务失败", error);
    logMain("error", "恢复拼多多改剧服务失败", error);
  }
}

function repairServiceStatus() {
  return { running: repairWorker.running, busy: repairWorker.busy, retrying: repairWorker.retrying,
    blockedAccounts: repairLoginBlocked.size };
}

export async function runPddEpisodeCommand(request: RepairCommand, selectedFile?: string, source = "界面"): Promise<Record<string, unknown>> {
  if (request.action === "repair_logs") return repairLog.recent(request);
  if (["worker_status", "paths", "accounts", "history"].includes(request.action))
    return dispatchRepair(request, selectedFile, source).catch(error => {
      repairLog.failure("读取改剧状态失败", error, { action: request.action, source });
      throw error;
    });
  return repairLog.run(source, request, () => dispatchRepair(request, selectedFile, source));
}

async function dispatchRepair(request: RepairCommand, selectedFile: string | undefined, source: string): Promise<Record<string, unknown>> {
  if (request.action === "browser_visibility") return controlRepairBrowser(request);
  if (["worker_status", "worker_start", "worker_stop"].includes(request.action)) {
    if (request.action === "worker_stop") repairScheduler.cancelPending();
    if (request.action !== "worker_status") await repairWorker.setRunning(request.action === "worker_start", source);
    const accountKey = typeof workerCommand?.accountKey === "string" ? workerCommand.accountKey : lastRepairAccountKey;
    const browser = accountKey ? await repairBrowserState(accountKey).catch(error => {
      logMain("warn", "读取改剧浏览器状态失败", error);
    }) : undefined;
    return { ...repairServiceStatus(), accountKey, browser };
  }
  if (request.action === "paths") return { ...await repairDirectories(), repairService: repairServiceStatus() };
  if (request.action === "accounts") return executeRepair(request);
  if (!repairWorker.running && ["renew_cover", "repair_cover", "recover_task", "discover_numbers", "create", "download", "prepare", "next", "handoff", "upload", "retry", "queue_rebuild", "replace", "replace_batch", "correct_numbers"].includes(request.action))
    throw Error("改剧服务未启动，请先在改剧页点击「启动服务」");
  if(request.action==="history"){
    const {repairsDir}=await repairDirectories();
    const {listEpisodeHistory}=await import("@dramabridge/pinduoduo-drama-automation");
    const rows = await listEpisodeHistory(repairsDir);
    const active = workerCommand;
    if (!active) return { rows };
    const uploading = new Map(active.action === "upload" && Array.isArray(active.batch)
      ? active.batch.map(item => [item.feedId, item.sha] as const) : []);
    // Show live work without persisting a stale "uploading" state across restarts.
    return { rows: rows.map(row => {
      if (!sameRepairTask(row, active)) return row;
      return { ...row, activeAction: active.action, deleteBlocked: "后台正在处理该剧，暂不能删除任务", episodes: row.episodes.map(ep =>
        ep.stage === "pending_upload" && !!ep.sha && uploading.get(ep.feedId) === ep.sha
          ? { ...ep, stage: "uploading" } : ep
      ) };
    }) };
  }
  const queued = Date.now();
  repairLog.write("进入调度队列", { busy: repairWorker.busy, phase: workerCommand?.action });
  return repairScheduler.run(request, workerCommand, async claim => {
    repairLog.write("开始执行", { durationMs: Date.now() - queued });
    const serviceWasRunning = repairWorker.running;
    try {
      return await runForegroundRepair(request, selectedFile, claim);
    } finally {
      if (serviceWasRunning && !repairWorker.running && !repairWorker.busy) {
        await closeIdleRepairBrowsers().catch(error => logMain("warn", "关闭空闲改剧浏览器失败", error));
      }
    }
  });
}

async function runForegroundRepair(request: RepairCommand, selectedFile: string | undefined, claim: (topic: string) => void) {
  if (request.action === "cleanup_completed") {
    const { cleanupCompletedDrama } = await import("@dramabridge/pinduoduo-drama-automation");
    return await cleanupCompletedDrama((await repairDirectories()).repairsDir, request);
  }
  if (request.action === "delete_task") {
    const { deleteRepairTask } = await import("@dramabridge/pinduoduo-drama-automation");
    return await deleteRepairTask((await repairDirectories()).repairsDir, request);
  }
  if(request.action==="record_plan"){
    const {recordEditPlan}=await import("@dramabridge/pinduoduo-drama-automation");
    return await recordEditPlan((await repairDirectories()).repairsDir,request);
  }
  if(["handoff","upload","retry"].includes(request.action)){
    const {handoffEpisode}=await import("@dramabridge/pinduoduo-drama-automation");
    const result=await handoffEpisode((await repairDirectories()).repairsDir,request,request.action==="retry");
    setImmediate(()=>void repairWorker.tick());
    return result;
  }
  const result=await executeRepair(request,selectedFile,undefined,claim);
  if(request.action==="queue_rebuild")setImmediate(()=>void repairWorker.tick());
  return result;
}

async function executeRepair(request:RepairCommand,selectedFile?:string,workerRoot?:string,claimRepairTopic?: (topic: string) => void):Promise<Record<string,unknown>> {
    const repository=getUploadRecordsRepository();
    const accounts=await repository.accounts();
    if(request.action==="accounts")return {accounts:accounts.map(a=>({accountKey:repairAccountKey(a),name:a.name,creatorName:a.creatorName}))};
    assertGlobalDirectoriesConfigured();
    const account=accounts.find(a=>repairAccountKey(a)===request.accountKey);
    if(!account)throw Error("账号配置已变化，请刷新账号列表");
    if (["upload_issues", "inspect_publish_batch", "confirm_publish_batch", "retry_failed_upload"].includes(request.action))
      return handleUploadIssue(repository, account.id, request, topic =>
        executeRepair({ action: "bound_videos", accountKey: request.accountKey, topic }));
    if (request.action === "login") {
      const { closeIdlePinduoduoBrowsers } = await import("@dramabridge/pinduoduo-drama-automation");
      await closeIdlePinduoduoBrowsers(pddLoginTarget(account.phone).userDataDir);
      await loginToCollectionAccount("pinduoduo-drama", {
        accountId: account.phone, accountName: account.name, cron: null,
      }, pddLoginTarget);
      if (process.platform === "win32") {
        const { profilePinduoduoBrowser, setPinduoduoBrowserVisibility } = await import("@dramabridge/pinduoduo-drama-automation");
        const target = pddLoginTarget(account.phone).userDataDir;
        const browser = profilePinduoduoBrowser(target);
        if (browser && !browser.headless) await setPinduoduoBrowserVisibility(browser.context, target, true);
      }
      return { opened: true, message: "请在浏览器完成登录和验证，随后检查改剧账号。" };
    }
    const config=readConfig();
    const paths=storagePaths({...config,accountProfileName:account.phone});
    repairBrowserDirectories.set(repairAccountKey(account), paths.userDataDir);
    lastRepairAccountKey = repairAccountKey(account);
    const outputRoot=(await repairDirectories()).repairsDir;
    if(workerRoot&&workerRoot!==outputRoot)throw Error("运行目录已变更，请核对改剧文件");
    ensureStorageDirectories(paths);
    const {runEpisodeCommand, PinduoduoLoginRequiredError}=await import("@dramabridge/pinduoduo-drama-automation");
    if (repairLoginBlocked.has(repairAccountKey(account)) && request.action !== "check_login")
      throw new PinduoduoLoginRequiredError("该账号未登录、登录失效或需验证，任务已暂停。请在「改剧账号」完成登录后点击「检查账号」恢复。");
    const result = await runEpisodeCommand({
      accountKey:repairAccountKey(account),outputRoot,
      accountPhone:account.phone,accountProfileName:account.name,userDataDir:paths.userDataDir,
      keepBrowserOpen: repairWorker.running,
      claimRepairTopic,
      canFillMissing: workerRoot && request.action === "review_bindings"
        ? () => repairWorker.running && !repairWorker.quitting && !repairScheduler.writing
        : undefined,
      log: (event, data) => repairLog.write(event, data, data.error ? "error" : Array.isArray(data.missing) && data.missing.length ? "warn" : "info"),
      onLoginState: async state => {
        repairLog.write("登录检查", { state }, state === "login-required" ? "warn" : "info");
        if (state === "login-required") {
          repairLoginStates.set(paths.userDataDir, state);
          repairLoginBlocked.set(repairAccountKey(account), state);
        }
      },
      credentialStatePath:paths.credentialStatePath,
      resolveFullDrama: title => fullResourceSource().resolve(title),
      generateCover: async (title, reason, dir) => generateRepairCover(await coverSource.resolve(title), reason, dir),
      resolveCoverSynopsis: title => coverSource.resolve(title),
      downloadedOriginal: (resourceName,shareText) => {
        const video=getExternalBaiduNetdiskDownloadRecord({resourceName,shareText});
        return video?.state==="completed" && video.localPath && existsSync(video.localPath) ? video.localPath : undefined;
      },
      ensureBaiduNetdiskResource: request => ensureBaiduNetdiskShareDownloaded({...request,requesterPlatform:"pinduoduo-drama"}),
      config:{creatorName:account.creatorName,browser: { ...pddBrowserConfig(config), ...(process.platform === "win32" ? { headless: false,
        hidden: repairWindowStore().get("hiddenByAccount")[repairAccountKey(account)] ?? config.headless === "true" } : {}) },
        video: {
          localEpisodeVideoRoot: config.localEpisodeVideoRoot,
          baiduNetdiskDownloadRetryAttempts:config.baiduNetdiskDownloadRetryAttempts,
          videoUploadTimeoutMinutes: config.videoUploadTimeoutMinutes,
        }},
      checkAccount:async()=>{
        if(repairWorker.quitting || (await repairDirectories()).repairsDir!==outputRoot) throw Error("应用已停止或运行目录已变化，取消提交");
        if(!(await repository.accounts()).some(a=>repairAccountKey(a)===request.accountKey))throw Error("账号已停用或变化，停止提交");
      }
    },request,selectedFile);
    if (request.action === "check_login" && result.verified) {
      repairLoginStates.set(paths.userDataDir, "logged-in");
      repairLoginBlocked.delete(repairAccountKey(account));
      setImmediate(() => void repairWorker.tick());
    }
    return result;
}

let stopCollection: (() => void) | undefined;

export function registerPinduoduoDramaPlatformHandlers() {
  initializeRepairWorker();
  ipcMain.handle("pinduoduo-drama:episodes:run",async(event,request:Record<string,unknown>&{action:string})=>{
    if (request.action === "repair-accounts") return readRepairAccounts(request.statusOnly === true);
    if(request.action==="open"){
      const {repairsDir}=await repairDirectories();
      const {accountKey,uid,topic}=request;
      const sub=typeof accountKey==="string"&&/^[a-f0-9]{64}$/.test(accountKey)&&typeof uid==="string"&&/^\d+$/.test(uid)&&typeof topic==="string"&&/^\d+$/.test(topic);
      return openExistingPath(sub?path.join(repairsDir,accountKey,uid,topic):repairsDir);
    }
    if(request.action!=="choose")return runPddEpisodeCommand(request);
    if (!repairWorker.running) throw Error("改剧服务未启动，请先点击「启动服务」");
    const parent=BrowserWindow.fromWebContents(event.sender);
    const options:Electron.OpenDialogOptions={title:"选择第"+String(request.position)+"集的修改成片",filters:[{name:"视频",extensions:["mp4"]}],properties:["openFile"]};
    const selected=await(parent?dialog.showOpenDialog(parent,options):dialog.showOpenDialog(options));
    if(selected.canceled||!selected.filePaths[0])return null;
    return runPddEpisodeCommand({...request,action:"prepare"},selected.filePaths[0]);
  });
  const list = registerCollectionAccountHandlers("pinduoduo-drama", pddLoginTarget);
  stopCollection = registerPinduoduoCollection(list, id => {
    process.env.PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsersPath();
    return pddLoginTarget(id);
  }, () => readConfig().browserExecutablePath);
  registerPinduoduoRepairHandlers({
    outputRoot: () => runPaths(storagePaths().runDataDir).outputDir,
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
    const paths = runPaths(config.runDataDir);
    return {
      materialRoot: config.localEpisodeVideoRoot,
      outputRoot: config.runDataDir ? path.join(paths.outputDir, "script-ai") : "",
      logFilePath: paths.logFilePath,
    };
  }, (fields, signal) => refreshRepairPlayback(fields, signal, phone => {
    const config = readConfig();
    return { userDataDir: storagePaths({ ...config, accountProfileName: phone }).userDataDir,
      config: { browser: pddBrowserConfig(config) } };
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
        config: { creatorName: account.creatorName, browser: pddBrowserConfig(config) },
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
      return openStoragePath(storagePaths(), key, configPath());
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
  stopCollection?.();
  const { closeIdlePinduoduoBrowsers } = await import("@dramabridge/pinduoduo-drama-automation");
  await closeIdlePinduoduoBrowsers();
  await runtimeController.stop();
}
