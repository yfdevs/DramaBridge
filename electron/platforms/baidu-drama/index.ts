import { accountRunPaths, assetPaths, runPaths } from "@dramabridge/file-utils";
import { registerCollectionAccountHandlers } from "../shared/collection-accounts";
import { registerBaiduCollection } from "./collection";
import { accountProfileAliases } from "../shared/account-profiles";
import { createAccountRuntimeGroup, stopAccountRuntimes } from "../shared/account-runtime-group";
import { registerAccountControl } from "../shared/account-control";
import { app, net } from "electron";
import { trpcIpc as ipcMain } from "../../ipc";
import Store from "electron-store";
import { randomUUID } from "node:crypto";
import { getBaiduWorkerId } from "./worker-identity";
import { createValidatedStore } from "../../core/config-store";
import cron, { type ScheduledTask } from "node-cron";
import { existsSync, statSync } from "node:fs";
import { lstat, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  directoryDefaultPath,
  ensureDirectories,
  normalizePlatformRunDataDir,
  numberText,
  openExistingPath,
  playwrightBrowsersPath,
  resolveFromAppRoot,
  RuntimeController,
  selectDirectory,
} from "../shared";
import { cleanupBaiduNetdiskPlayletAfterTaskSuccess, ensureBaiduNetdiskShareDownloaded } from "../baidu-netdisk";
import { createElectronPlatformLogger } from "../../platform-logger";
import { registerRuntimeAssetCleanupRoot } from "../../runtime-asset-cleanup";
import {
  assertGlobalDirectoriesConfigured,
  createConfiguredAiClient,
  getConfiguredAiCoverGenerationRetryAttempts,
  getConfiguredAiImageModel,
  resolveGlobalPlatformDirectories,
} from "../../global-app-config";

type BaiduDramaAccount = {
  id: number;
  accountId: string;
  accountName: string;
  loginAccount?: string | null;
  rpaProfileKey?: string | null;
};

type BaiduDramaAccountRuntimeStatus = {
  platform: "baidu-drama";
  running: boolean;
  statusMessage?: string;
  runtimeError?: string;
  loginState: "login-required" | "logged-in" | "unknown";
  activeUrl?: string;
  createUrl: string;
  loginUrl: string;
  userDataDir: string;
  taskClaimResumeAt?: number;
  lastTask?: {
    accountTaskId: number;
    originalTitle: string;
    status: "running" | "succeeded" | "failed";
    errorMessage?: string;
    updatedAt: string;
  };
};

type BaiduDramaAccountRuntime = {
  getStatus: () => BaiduDramaAccountRuntimeStatus;
  stop: () => Promise<void>;
};

type BaiduDramaRuntimeStatus = {
  platform: "baidu-drama";
  running: boolean;
  createUrl: string;
  loginUrl: string;
  accounts: Array<BaiduDramaAccountRuntimeStatus & {
    accountId: string;
    accountName: string;
    loginAccount?: string | null;
    launched: boolean;
  }>;
};

type BaiduDramaRuntime = {
  getStatus: () => BaiduDramaRuntimeStatus;
  stop: () => Promise<void>;
};

export type BaiduDramaConfig = {
  apiBaseUrl: string;
  localEpisodeVideoRoot: string;
  baiduNetdiskDownloadRetryAttempts: string;
  episodeUploadWaitTimeoutMinutes: string;
  supportDistribution: string;
  distributionMaterial: string;
  headless: string;
  operationDelaySeconds: string;
  taskPollIntervalSeconds: string;
  runDataDir: string;
  logRetentionDays: string;
};

type BaiduDramaStoragePaths = {
  runDataDir: string;
  accountDir: string;
  userDataDir: string;
  credentialStatePath: string;
  assetDownloadDir: string;
  logDir: string;
  logFilePath: string;
};

export type BaiduDramaServiceStatus = BaiduDramaRuntimeStatus & { pid: number | null };
type BaiduDramaStore = {
  installationId?: string;
  config: Partial<BaiduDramaConfig>;
  taskClaimResumeAtByAccount?: Record<string, number>;
};

const defaultConfig: BaiduDramaConfig = {
  apiBaseUrl: "http://180.184.76.232:19090",
  localEpisodeVideoRoot: "",
  baiduNetdiskDownloadRetryAttempts: "3",
  episodeUploadWaitTimeoutMinutes: "120",
  supportDistribution: "false",
  distributionMaterial: "",
  headless: "false",
  operationDelaySeconds: "0",
  taskPollIntervalSeconds: "10",
  runDataDir: ".drama-runs/baidu-drama",
  logRetentionDays: "3",
};

const runtimeController = new RuntimeController<BaiduDramaRuntime>();
const baiduAiCoverTemporaryFilePattern = /^\.generated-(?:landscape|portrait)-\d+-\d+\.image$/;
const baiduAiCoverTemporaryFileRetentionMs = 24 * 60 * 60 * 1_000;
let store: Store<BaiduDramaStore> | null = null;
let temporaryAssetCleanupTask: ScheduledTask | null = null;

function getStore() {
  store ??= createValidatedStore<BaiduDramaStore>({
    name: "baidu-drama-config",
    defaults: { config: defaultConfig },
  });
  return store;
}

function normalizeConfig(config: Partial<BaiduDramaConfig>): BaiduDramaConfig {
  return {
    apiBaseUrl: config.apiBaseUrl?.trim() || defaultConfig.apiBaseUrl,
    localEpisodeVideoRoot: config.localEpisodeVideoRoot?.trim() ?? "",
    baiduNetdiskDownloadRetryAttempts: numberText(
      config.baiduNetdiskDownloadRetryAttempts,
      defaultConfig.baiduNetdiskDownloadRetryAttempts,
      0,
    ),
    episodeUploadWaitTimeoutMinutes: numberText(
      config.episodeUploadWaitTimeoutMinutes,
      defaultConfig.episodeUploadWaitTimeoutMinutes,
      1,
    ),
    supportDistribution: config.supportDistribution === "true" ? "true" : "false",
    distributionMaterial: (config.distributionMaterial ?? "").slice(0, 1000),
    headless: config.headless ?? defaultConfig.headless,
    operationDelaySeconds: numberText(config.operationDelaySeconds, defaultConfig.operationDelaySeconds, 0),
    taskPollIntervalSeconds: numberText(config.taskPollIntervalSeconds, defaultConfig.taskPollIntervalSeconds, 1),
    runDataDir: config.runDataDir?.trim() || defaultConfig.runDataDir,
    logRetentionDays: numberText(config.logRetentionDays, defaultConfig.logRetentionDays, 1),
  };
}

function readConfig() {
  const config = normalizeConfig(getStore().get("config"));
  const directories = resolveGlobalPlatformDirectories("baidu-drama", {
    runDataDir: config.runDataDir,
    localMaterialRoot: config.localEpisodeVideoRoot,
  });
  return {
    ...config,
    runDataDir: directories.runDataDir,
    localEpisodeVideoRoot: directories.localMaterialRoot,
  };
}

function taskClaimResumeAt(accountId: string) {
  const resumeAt = getStore().get("taskClaimResumeAtByAccount", {})[accountId];
  if (!resumeAt || resumeAt <= Date.now()) return undefined;
  return resumeAt;
}

function saveTaskClaimResumeAt(accountId: string, resumeAt: number) {
  const resumeAtByAccount = getStore().get("taskClaimResumeAtByAccount", {});
  getStore().set("taskClaimResumeAtByAccount", {
    ...resumeAtByAccount,
    [accountId]: resumeAt,
  });
}

function storagePaths(
  config = readConfig(),
  accountProfileName = "default",
): BaiduDramaStoragePaths {
  return accountRunPaths(resolveFromAppRoot(config.runDataDir), accountProfileName);
}

function registerBaiduRuntimeAssetCleanup(config = readConfig()) {
  registerRuntimeAssetCleanupRoot({
    platform: "baidu-drama",
    rootPath: runPaths(storagePaths(config).runDataDir).assetsDir,
    maxDepth: 2,
    retentionMs: 3 * 60 * 60 * 1000,
  });
}

function baiduDramaPlatformLogger(scope = "runtime") {
  const paths = storagePaths();
  return createElectronPlatformLogger({
    platform: "baidu-drama",
    scope,
    logDir: paths.logDir,
    retentionDays: Number.parseInt(readConfig().logRetentionDays, 10) || 3,
  });
}

function isMissingPathError(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function removeBaiduTemporaryAsset(target: string, recursive = false) {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      await rm(target, { recursive, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return;
      if (!["EBUSY", "EACCES", "EPERM"].includes(code ?? "") || attempt >= 5) throw error;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, attempt * 500);
      });
    }
  }
}

function safeDirectChild(root: string, entryName: string) {
  const target = path.resolve(root, entryName);
  const relative = path.relative(root, target);
  if (
    relative !== entryName
    || relative.startsWith("..")
    || path.isAbsolute(relative)
  ) {
    return null;
  }
  return target;
}

async function cleanupStaleBaiduTemporaryAssets(now = new Date()) {
  const config = readConfig();
  const assetsRoot = runPaths(resolveFromAppRoot(config.runDataDir)).assetsDir;
  const aiCoverCutoffMs = now.getTime() - baiduAiCoverTemporaryFileRetentionMs;
  const rootEntries = await readdir(assetsRoot, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissingPathError(error)) return [];
    throw error;
  });
  const accountAssetRoots: string[] = [];
  let deletedFileCount = 0;
  let failedCount = 0;

  for (const rootEntry of rootEntries) {
    if (!rootEntry.isDirectory() || rootEntry.isSymbolicLink()) continue;
    const rootDirectory = safeDirectChild(assetsRoot, rootEntry.name);
    if (!rootDirectory) continue;

    // Upload staging directories are handled by the shared lease-aware cleanup.
    if (/^episode-upload-\d+$/.test(rootEntry.name)) continue;

    accountAssetRoots.push(rootDirectory);
  }

  for (const accountAssetRoot of accountAssetRoots) {
    const cacheRoot = assetPaths(accountAssetRoot).generatedCovers;
    const cacheRootStat = await lstat(cacheRoot).catch((error: unknown) => {
      if (isMissingPathError(error)) return undefined;
      failedCount += 1;
      baiduDramaPlatformLogger("storage").warn("AI cover cache directory check failed; ignored", {
        path: cacheRoot,
        error,
      });
      return undefined;
    });
    if (!cacheRootStat?.isDirectory() || cacheRootStat.isSymbolicLink()) continue;

    const cacheEntries = await readdir(cacheRoot, { withFileTypes: true }).catch((error: unknown) => {
      if (isMissingPathError(error)) return [];
      failedCount += 1;
      baiduDramaPlatformLogger("storage").warn("AI cover cache directory scan failed; ignored", {
        path: cacheRoot,
        error,
      });
      return [];
    });
    for (const cacheEntry of cacheEntries) {
      if (!cacheEntry.isDirectory() || cacheEntry.isSymbolicLink()) continue;
      const cacheDirectory = safeDirectChild(cacheRoot, cacheEntry.name);
      if (!cacheDirectory) continue;
      const entries = await readdir(cacheDirectory, { withFileTypes: true }).catch((error: unknown) => {
        if (isMissingPathError(error)) return [];
        failedCount += 1;
        baiduDramaPlatformLogger("storage").warn("AI cover cache subdirectory scan failed; ignored", {
          path: cacheDirectory,
          error,
        });
        return [];
      });
      for (const entry of entries) {
        if (!entry.isFile() || !baiduAiCoverTemporaryFilePattern.test(entry.name)) continue;
        const file = safeDirectChild(cacheDirectory, entry.name);
        if (!file) continue;
        const fileStat = await stat(file).catch((error: unknown) => {
          if (isMissingPathError(error)) return undefined;
          failedCount += 1;
          baiduDramaPlatformLogger("storage").warn("AI cover temporary file check failed; ignored", {
            path: file,
            error,
          });
          return undefined;
        });
        if (!fileStat?.isFile() || fileStat.mtimeMs > aiCoverCutoffMs) continue;

        try {
          await removeBaiduTemporaryAsset(file);
          deletedFileCount += 1;
        } catch (error) {
          failedCount += 1;
          baiduDramaPlatformLogger("storage").warn("AI cover temporary file cleanup failed; ignored", {
            path: file,
            error,
          });
        }
      }
    }
  }

  baiduDramaPlatformLogger("storage").info("Temporary file scheduled cleanup completed", {
    deletedFileCount,
    failedCount,
    aiCoverRetentionHours: baiduAiCoverTemporaryFileRetentionMs / 3_600_000,
  });
}

function scheduleBaiduTemporaryAssetCleanup() {
  if (temporaryAssetCleanupTask) return;

  const runCleanup = () => cleanupStaleBaiduTemporaryAssets().catch((error: unknown) => {
    baiduDramaPlatformLogger("storage").warn("Temporary file scheduled cleanup failed; ignored", { error });
  });
  temporaryAssetCleanupTask = cron.schedule("0 * * * *", runCleanup, {
    name: "baidu-temporary-asset-cleanup",
    timezone: "Asia/Shanghai",
    noOverlap: true,
    unref: true,
  });
  void runCleanup();
  baiduDramaPlatformLogger("storage").info("Temporary file scheduled cleanup enabled", {
    targets: "AI cover originals",
    aiCoverRetention: "24 hours",
    schedule: "on startup and every hour",
  });
}

function ensureStorageDirectories(paths = storagePaths()) {
  ensureDirectories([paths.runDataDir, paths.accountDir, paths.userDataDir, paths.assetDownloadDir, paths.logDir]);
}

async function defaultStoppedStatus(): Promise<BaiduDramaServiceStatus> {
  return {
    platform: "baidu-drama",
    running: false,
    createUrl: "https://duanju.baidu.com/builder/rc/edit?type=playlet&sub_type=create_playlet_type&action=new",
    loginUrl: "https://duanju.baidu.com/builder/theme/playletPlat/product",
    accounts: [],
    pid: null,
  };
}

async function status(): Promise<BaiduDramaServiceStatus> {
  const runtime = runtimeController.current;
  if (!runtime) return defaultStoppedStatus();

  const runtimeStatus = runtime.getStatus();
  if (!runtimeStatus.running) {
    await runtimeController.stop();
    return defaultStoppedStatus();
  }
  return { ...runtimeStatus, pid: process.pid };
}

const accountProfiles = accountProfileAliases("baidu-drama");

async function startRuntime(selectedAccountIds: unknown) {
  return createAccountRuntimeGroup(selectedAccountIds, (id, canClaimTask) => startAccountRuntime([id], canClaimTask), { parallelStartup: true });
}

async function startAccountRuntime(selectedAccountIds: string[], canClaimTask: () => boolean) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsersPath();
  const config = readConfig();
  const configuredVideoRoot = config.localEpisodeVideoRoot.trim();
  if (!configuredVideoRoot) {
    throw new Error("请先在百度短剧配置中选择剧集视频根目录，再启动服务");
  }
  const localEpisodeVideoRoot = resolveFromAppRoot(configuredVideoRoot);
  if (!existsSync(localEpisodeVideoRoot) || !statSync(localEpisodeVideoRoot).isDirectory()) {
    throw new Error(`百度短剧剧集视频根目录不存在或不是文件夹：${localEpisodeVideoRoot}`);
  }
  const { fetchBaiduDramaAccounts, startBaiduDramaRuntime } = await import("@dramabridge/baidu-drama-automation") as {
    fetchBaiduDramaAccounts: (apiBaseUrl: string) => Promise<BaiduDramaAccount[]>;
    startBaiduDramaRuntime: (options: Record<string, unknown>) => Promise<BaiduDramaAccountRuntime>;
  };
  const availableAccounts = await fetchBaiduDramaAccounts(config.apiBaseUrl);
  accountProfiles.remember(availableAccounts);
  const accounts = availableAccounts.filter(account => selectedAccountIds.includes(account.accountId));
  if (accounts.length !== selectedAccountIds.length) throw new Error("所选百度账号已失效，请刷新账号列表后重试");
  if (!accounts.length) throw new Error("BAIDU_DRAMA_ENABLED_ACCOUNT_NOT_FOUND");

  const accountRuntimes: Array<{
    account: BaiduDramaAccount;
    runtime: BaiduDramaAccountRuntime;
  }> = [];
  let running = true;

  try {
    baiduDramaPlatformLogger("browser").info("Starting account browsers in parallel", {
      accountCount: accounts.length,
      accounts: accounts.map((account) => ({
        accountId: account.accountId,
        accountName: account.accountName,
      })),
    });
    const startupResults = await Promise.allSettled(accounts.map(async (account) => {
      const accountProfileName = accountProfiles.resolve(account.accountId, key => storagePaths(config, key).userDataDir);
      const paths = storagePaths(config, accountProfileName);
      ensureStorageDirectories(paths);
      const runtime = await startBaiduDramaRuntime({
        fetchCdnScript: (url: string, init: RequestInit) => net.fetch(url, init),
        workerId: await getBaiduWorkerId(() => {
          const saved = getStore().get("installationId");
          if (saved) return saved;
          const generated = randomUUID();
          getStore().set("installationId", generated);
          return generated;
        }),
        canClaimTask,
        accountProfileName,
        baiduAccountId: account.accountId,
        baiduAccountName: account.accountName,
        userDataDir: paths.userDataDir,
        credentialStatePath: paths.credentialStatePath,
        assetDownloadDir: paths.assetDownloadDir,
        logFilePath: paths.logFilePath,
        logRetentionDays: Number.parseInt(config.logRetentionDays, 10),
        localEpisodeVideoRoot,
        baiduNetdiskDownloadRetryAttempts: Number.parseInt(config.baiduNetdiskDownloadRetryAttempts, 10),
        supportDistribution: config.supportDistribution === "true",
        distributionMaterial: config.distributionMaterial,
        episodeUploadWaitTimeoutMinutes: Number.parseFloat(config.episodeUploadWaitTimeoutMinutes),
        taskPollIntervalMs: Number.parseFloat(config.taskPollIntervalSeconds) * 1000,
        taskClaimResumeAt: taskClaimResumeAt(account.accountId),
        onTaskClaimPaused: (resumeAt: number) =>
          saveTaskClaimResumeAt(account.accountId, resumeAt),
        createAiClient: createConfiguredAiClient,
        aiImageModel: getConfiguredAiImageModel(),
        aiCoverGenerationRetryAttempts: getConfiguredAiCoverGenerationRetryAttempts(),
        apiConfig: { baseUrl: config.apiBaseUrl },
        ensureBaiduNetdiskResource: (request: Parameters<typeof ensureBaiduNetdiskShareDownloaded>[0]) => ensureBaiduNetdiskShareDownloaded({
          ...request,
          requesterPlatform: "baidu-drama",
        }),
        cleanupBaiduNetdiskResourceAfterTaskSuccess: cleanupBaiduNetdiskPlayletAfterTaskSuccess,
        config: {
          browser: {
            headless: config.headless === "true",
            slowMo: Number.parseFloat(config.operationDelaySeconds) * 1000,
          },
        },
      });
      return { account, runtime };
    }));
    for (const [index, result] of startupResults.entries()) {
      if (result.status === "fulfilled") accountRuntimes.push(result.value);
      else {
        baiduDramaPlatformLogger("browser").error("账号启动失败，其他账号继续运行", {
          accountId: accounts[index]!.accountId,
          accountName: accounts[index]!.accountName,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      }
    }
    const startupFailure = startupResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    // A failed login/browser belongs to this account only. Successful runtimes
    // may already be uploading; never roll them back for a sibling failure.
    if (startupFailure && accountRuntimes.length === 0) {
      throw startupFailure.reason;
    }
  } catch (error) {
    running = false;
    await Promise.allSettled(accountRuntimes.map(({ runtime }) => runtime.stop()));
    throw error;
  }

  return {
    getStatus(): BaiduDramaRuntimeStatus {
      const runtimeAccounts = accountRuntimes.map(({ account, runtime }) => {
        const accountStatus = runtime.getStatus();
        return {
          ...accountStatus,
          accountId: account.accountId,
          accountName: account.accountName,
          loginAccount: account.loginAccount,
          launched: accountStatus.running,
        };
      });
      if (runtimeAccounts.every((account) => !account.launched)) running = false;
      return {
        platform: "baidu-drama",
        running,
        createUrl: "https://duanju.baidu.com/builder/rc/edit?type=playlet&sub_type=create_playlet_type&action=new",
        loginUrl: "https://duanju.baidu.com/builder/theme/playletPlat/product",
        accounts: runtimeAccounts,
      };
    },
    async stop() {
      running = false;
      await stopAccountRuntimes(accountRuntimes.map(({ runtime }) => runtime));
      baiduDramaPlatformLogger("browser").info("All account browsers stopped");
    },
  };
}

export function getBaiduDramaBrowserInstanceCount() {
  return runtimeController.current
    ?.getStatus()
    .accounts.filter((account) => account.launched).length ?? 0;
}

export function getBaiduDramaRunningPlatformCount() {
  return runtimeController.current?.getStatus().running ? 1 : 0;
}

export function getBaiduDramaPlatformRuntimeSummary() {
  const runtime = runtimeController.current?.getStatus();
  const runningAccounts = runtime?.accounts.filter((account) => account.launched) ?? [];
  return {
    platform: "baidu-drama" as const,
    running: Boolean(runtime?.running),
    startedAt: runtimeController.startedAt,
    browserInstanceCount: runningAccounts.length,
    browserInstances: runningAccounts.map((account) => ({
      id: account.accountId,
      label: account.accountName,
      loginState: account.loginState,
      activeUrl: account.activeUrl,
    })),
    logDir: storagePaths().logDir,
  };
}

export function openBaiduDramaLogDir() {
  const paths = storagePaths();
  ensureDirectories([paths.logDir]);
  return openExistingPath(paths.logDir);
}

let stopCollection: (() => void) | undefined;

export function registerBaiduDramaPlatformHandlers() {
  const target = (id: string) => {
    const config = readConfig();
    const profile = accountProfiles.resolve(id, key => storagePaths(config, key).userDataDir);
    return storagePaths(config, profile);
  };
  const list = registerCollectionAccountHandlers("baidu-drama", target);
  stopCollection = registerBaiduCollection(list, id => {
    process.env.PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsersPath();
    return target(id);
  });
  registerAccountControl({ platform: "baidu-drama", controller: runtimeController, start: startRuntime, status });
  registerBaiduRuntimeAssetCleanup();
  scheduleBaiduTemporaryAssetCleanup();

  ipcMain.handle("baidu-drama:config:get", () => ({
    config: readConfig(),
    path: getStore().path,
    storagePaths: storagePaths(),
    restartRequired: false,
  }));
  ipcMain.handle("baidu-drama:config:save", (_event, config: BaiduDramaConfig) => {
    const nextConfig = normalizeConfig(config);
    getStore().set("config", nextConfig);
    registerBaiduRuntimeAssetCleanup(readConfig());
    return {
      config: nextConfig,
      path: getStore().path,
      storagePaths: storagePaths(nextConfig),
      restartRequired: runtimeController.running || runtimeController.startingPromise !== null,
    };
  });
  ipcMain.handle("baidu-drama:config:select-run-data-dir", async (event, currentPath?: string) => {
    const selected = await selectDirectory(event, {
      title: "选择百度短剧运行数据目录",
      defaultPath: directoryDefaultPath(currentPath, app.getPath("documents")),
      properties: ["openDirectory", "createDirectory"],
    });
    return normalizePlatformRunDataDir(selected, "baidu-drama");
  });
  ipcMain.handle("baidu-drama:config:select-local-episode-video-root", (event, currentPath?: string) =>
    selectDirectory(event, {
      title: "选择百度短剧剧集视频根目录",
      defaultPath: directoryDefaultPath(currentPath, app.getPath("videos")),
      properties: ["openDirectory", "createDirectory"],
    }),
  );
  ipcMain.handle("baidu-drama:service:status", async () => ({ ...await status(), serviceAction: runtimeController.pendingAction }));
  ipcMain.handle("baidu-drama:accounts:list", async () => {
    const { fetchBaiduDramaAccounts } = await import("@dramabridge/baidu-drama-automation");
    const accounts = await fetchBaiduDramaAccounts(readConfig().apiBaseUrl);
    accountProfiles.remember(accounts);
    return accounts.map(account => ({ accountId: account.accountId, accountName: account.accountName }));
  });
  ipcMain.handle("baidu-drama:service:start", async (_event, input: unknown) => {
    if (!Array.isArray(input) || !input.length || input.some(id => typeof id !== "string" || !id.trim())) {
      throw new Error("请先选择要启动的百度账号");
    }
    const selectedAccountIds = [...new Set(input as string[])];
    assertGlobalDirectoriesConfigured();
    await runtimeController.start(() => startRuntime(selectedAccountIds));
    return status();
  });
  ipcMain.handle("baidu-drama:service:stop", async () => {
    await runtimeController.stop();
    return status();
  });
}

export function stopBaiduDramaPlatformRuntime() {
  runtimeController.stopInBackground();
}

export function stopBaiduDramaPlatformService() {
  stopCollection?.();
  return runtimeController.stop();
}
