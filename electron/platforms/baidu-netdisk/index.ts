import { app } from "electron";
import { emitIpcEvent, trpcIpc as ipcMain } from "../../ipc";
import Store from "electron-store";
import { createValidatedStore } from "../../core/config-store";
import { createAsyncCache } from "../../core/async-cache";
import {
  attachLocalMaterialRelease,
  releaseLocalMaterial,
  ensureAiPoster,
  selectBaiduEpisodePathsWithAi,
  VideoTranscodeQueue,
} from "@dramabridge/media-assets";
import { ensureBaiduNetdiskEpisodeVideos } from "@dramabridge/media-assets/baidu-netdisk";
import { formatDateKey } from "@dramabridge/automation-logging";
import { safeFileName } from "@dramabridge/file-utils";
import { createHash } from "node:crypto";
import { rm, utimes } from "node:fs/promises";
import path from "node:path";
import {
  BaiduNetdiskDownloadRecordsRepository,
  type BaiduNetdiskDownloadRecord,
  type BaiduNetdiskDownloadState,
} from "../../storage/baidu-netdisk";
import {
  createConfiguredAiClient,
  getConfiguredAiCoverGenerationRetryAttempts,
  getGlobalMaterialDirectory,
  getConfiguredAiImageModel,
  getConfiguredBaiduNetdiskDownloadTimeoutMs,
  isAiPosterFallbackEnabled,
  isBaiduNetdiskPlayletCleanupEnabled,
  isBaiduNetdiskAutoCleanupEnabled,
  resolveGlobalPlatformDirectories,
} from "../../global-app-config";
import { playwrightBrowsersPath, resolveFromAppRoot, selectDirectory } from "../shared";
import { createElectronPlatformLogger } from "../../platform-logger";
import { runRuntimeAssetCleanup } from "../../runtime-asset-cleanup";
import { MaterialDiskCleanup, baiduDownloadFailureReason } from "../../core/material-disk-cleanup";
import { readStorageDiskStatus } from "../../core/storage-disk";
import { captureMaterialFileIdentities, matchMaterialFileIdentities, preserveOriginalMaterialTimes, type MaterialFileIdentity } from "../../core/material-file-identities";
import { BaiduAutoCleanup, type AutoCleanupJournal } from "./auto-cleanup";
import { BAIDU_NETDISK_EXTERNAL_DIRECTORY } from "./material-location";
import { resetLocalResourceForRedownload } from "./redownload";

export type BaiduNetdiskConfig = {
  debugPort: string;
  executablePath: string;
};

type BaiduNetdiskStore = {
  config: Partial<BaiduNetdiskConfig> & Record<string, string | undefined>;
};

type BaiduNetdiskCdpStatus = {
  platform: "baidu-netdisk";
  isWindows: boolean;
  supported: boolean;
  os: string;
  port: number;
  appRunning: boolean;
  cdpRunning: boolean;
  ready: boolean;
  executablePath?: string;
  targetCount: number;
  checkedAt: string;
  message: string;
};

type BaiduNetdiskLaunchResult = {
  status: BaiduNetdiskCdpStatus;
  executablePath: string;
  restarted: boolean;
};

type BaiduNetdiskConfigResult = {
  config: BaiduNetdiskConfig;
  path: string;
};

type BaiduNetdiskShareInfo = {
  link: string;
  pwd: string;
  name: string;
};

type BaiduNetdiskRemoteEpisodeFile = {
  index: number;
  name: string;
  path: string;
  size?: number;
};

type BaiduNetdiskRemoteVideoListing = {
  rootPath: string;
  files: BaiduNetdiskRemoteEpisodeFile[];
  allVideoFiles: Array<{
    name: string;
    path: string;
    size?: number;
  }>;
  scannedDirs?: Array<{
    path: string;
    errno?: number;
    count: number;
    hasMore?: boolean;
    entries: Array<{
      name: string;
      path: string;
      isDir: boolean;
      size?: number;
    }>;
  }>;
  duplicateIndexes: number[];
  missingIndexes?: number[];
  aiSelectionApplied?: boolean;
};

type BaiduNetdiskShareDownloadResult = {
  share: BaiduNetdiskShareInfo;
  downloadRoot?: string;
  localPath?: string;
  expectedOwnershipImages?: number;
  expectedOwnershipFiles?: number;
  expectedPosterImages?: number;
  expectedAiProductionProofFiles?: number;
  expectedMetadataTextFiles?: number;
  expectedMetadataFiles?: number;
  remoteVideos?: BaiduNetdiskRemoteVideoListing;
  remoteMetadata?: {
    files: Array<{ name: string; path: string; size?: number }>;
    textFiles: Array<{ name: string; path: string; size?: number }>;
    roots: Array<{ path: string; fsId?: number | string }>;
  };
  inferredEpisodeCount?: number;
  temporaryTransfer?: {
    path: string;
    fsId: number | string;
    createdByAutomation: true;
  };
  remoteResourceRoot?: {
    path: string;
    fsId: number | string;
  };
  completed: boolean;
  skippedExisting: boolean;
  downloadDir: string;
};

type BaiduNetdiskShareDownloadRequest = {
  shareText?: string;
};

export type { BaiduNetdiskDownloadRecord, BaiduNetdiskDownloadState };
export { BAIDU_NETDISK_EXTERNAL_DIRECTORY } from "./material-location";

export type BaiduNetdiskEnsureDownloadedRequest = {
  timeoutMs?: number;
  pollIntervalMs?: number;
  requesterPlatform?: string;
  shareText: string;
  resourceName: string;
  localEpisodeVideoRoot: string;
  episodeCount?: number;
  episodeDownloadLimit?: number;
  episodeDownloadNumbers?: number[];
  inferEpisodeCount?: boolean;
  downloadEpisodeVideos?: boolean;
  downloadAssetMaterials?: boolean;
  forceAssetDownload?: boolean;
  forceRedownload?: boolean;
  requireAllDiscoveredAssets?: boolean;
  requiredOwnership?: {
    minimumImages?: number;
  };
  requiredOwnershipFiles?: number;
  requiredPosterImages?: number;
  posterFallback?: {
    title?: string;
    summary: string;
  };
  requiredAiProductionProofFiles?: number;
  requiredMetadataTextFiles?: number;
  mergeOwnershipMaterials?: boolean;
  videoTranscode?: {
    runDataDir: string;
    maxFileMegabytes: number;
    targetFileMegabytes: number;
    concurrency: number;
    threadsPerJob: number;
  };
  signal?: AbortSignal;
  onStableEpisodeFiles?: (files: Array<{
    index: number;
    file: string;
    size: number;
    modifiedAtMs: number;
  }>) => void;
};

function baiduNetdiskRunDataDir() {
  return resolveGlobalPlatformDirectories("baidu-netdisk", {
    runDataDir: resolveFromAppRoot(".drama-runs/baidu-netdisk"),
    localMaterialRoot: defaultBaiduNetdiskDownloadDir,
  }).runDataDir;
}

function baiduNetdiskLogDir() {
  return path.join(baiduNetdiskRunDataDir(), "logs");
}

function baiduNetdiskLogFilePath() {
  return path.join(baiduNetdiskLogDir(), `app-${formatDateKey()}.json`);
}

function baiduNetdiskLogger(
  scope = "netdisk",
  context?: Record<string, unknown>,
) {
  return createElectronPlatformLogger({
    platform: "baidu-netdisk",
    scope,
    context,
    logDir: baiduNetdiskLogDir(),
    retentionDays: 3,
  });
}

export type BaiduNetdiskDownloadRecordResult = {
  records: BaiduNetdiskDownloadRecord[];
  path: string;
};

const defaultBaiduNetdiskConfig: BaiduNetdiskConfig = {
  debugPort: "9337",
  executablePath: "",
};

const defaultBaiduNetdiskDownloadDir = path.join(app.getPath("downloads"), "DramaBridge");

let store: Store<BaiduNetdiskStore> | null = null;
let downloadRecordsRepository: BaiduNetdiskDownloadRecordsRepository | null = null;
type StableEpisodeFilesListener = NonNullable<
  BaiduNetdiskEnsureDownloadedRequest["onStableEpisodeFiles"]
>;

type ActiveDownloadOperation = {
  promise: Promise<BaiduNetdiskDownloadRecord>;
  stableEpisodeFilesListeners: Set<StableEpisodeFilesListener>;
  localPath: string;
};

const activeDownloadOperations = new Map<string, ActiveDownloadOperation>();
const appVideoTranscodeQueues = new Map<number, VideoTranscodeQueue>();
const pendingDownloadPaths = new Set<string>();
// Reference counts protect materials only while their consuming tasks are active.
const sessionMaterialPaths = new Map<string, number>();
type MaterialIdentityJournal = { directories: Record<string, MaterialFileIdentity[]> };
let materialIdentityStore: Store<MaterialIdentityJournal> | undefined;
function getMaterialIdentityStore(): Store<MaterialIdentityJournal> {
  return materialIdentityStore ??= createValidatedStore<MaterialIdentityJournal>({ name: "material-file-identities", defaults: { directories: {} } });
}
const diskCleanupIntervalMs = 5 * 60 * 1000;
let diskCleanupTimer: NodeJS.Timeout | null = null;
let diskCleanupOperation: Promise<void> | null = null;
let baiduCdpOperationTail: Promise<void> = Promise.resolve();
let queuedBaiduCdpOperations = 0;

function normalizedPathKey(value: string) {
  return path.resolve(value).toLowerCase();
}

function releaseSessionMaterial(localPath: string) {
  const key = normalizedPathKey(localPath);
  const count = sessionMaterialPaths.get(key) ?? 0;
  if (count <= 1) sessionMaterialPaths.delete(key);
  else sessionMaterialPaths.set(key, count - 1);
}
const materialDiskCleanup = new MaterialDiskCleanup({
  roots: () => [getGlobalMaterialDirectory()],
  beforeDelete: async directory => {
    const files = await captureMaterialFileIdentities(directory);
    const journal = getMaterialIdentityStore();
    const previous = journal.get("directories");
    journal.set("directories", { ...previous, [normalizedPathKey(directory)]: preserveOriginalMaterialTimes(files, previous[normalizedPathKey(directory)] ?? []) });
  },
  protectedPaths: () => [...pendingDownloadPaths, ...sessionMaterialPaths.keys(),
    ...[...activeDownloadOperations.values()].map(operation => operation.localPath),
    ...[...activeDownloadOperations.keys()].flatMap(id => {
      const record = getDownloadRecordsRepository().findById(id);
      return record?.downloadDir ? [record.downloadDir] : [];
    })],
  report: result => {
    baiduNetdiskLogger("storage").info("应用素材盘检查完成", {
      scannedDirectories: result.scannedDirectories, retainedDirectoryCount: result.retainedDirectoryCount,
      deletedCount: result.deleted.length, deleted: result.deleted,
      reclaimedBytes: result.reclaimedBytes, skipped: result.skipped, failures: result.failures,
    });
    if (result.pressured.length) baiduNetdiskLogger("storage").warn("素材盘占用仍超过80%", {
      directories: result.pressured, deletedCount: result.deleted.length,
      reason: result.deleted.length === 0 ? "素材正在使用或删除失败，具体原因见本次检查记录" : "闲置素材已清理，其余占用来自正在使用的素材或其他文件",
    });
  },
});
function runDiskCleanup(protectedExtraPaths: string[] = []) {
  if (diskCleanupOperation) return diskCleanupOperation;
  for (const value of protectedExtraPaths) pendingDownloadPaths.add(normalizedPathKey(value));
  diskCleanupOperation = (async () => {
    await materialDiskCleanup.run();
    // Runtime scratch directories have their own live-process leases.
    const disk = await readStorageDiskStatus(getGlobalMaterialDirectory());
    if (disk && disk.usedPercent >= 80) {
      await runRuntimeAssetCleanup({ reason: "disk-pressure", diskPressure: true });
    }
  })().finally(() => {
    for (const value of protectedExtraPaths) pendingDownloadPaths.delete(normalizedPathKey(value));
    diskCleanupOperation = null;
  });
  return diskCleanupOperation;
}
function startDiskCleanupMonitor() {
  if (diskCleanupTimer) return;
  const check = () => void runDiskCleanup().catch(error => baiduNetdiskLogger("storage").warn("应用素材盘检查失败", { error }));
  check();
  diskCleanupTimer = setInterval(check, diskCleanupIntervalMs);
  diskCleanupTimer.unref();
}
async function ensureDownloadDiskSpace(directories: string[], minimumBytes = 1024 ** 3) {
  for (const directory of new Set(directories)) {
    const disk = await readStorageDiskStatus(directory);
    if (disk && disk.availableBytes < minimumBytes) {
      await runDiskCleanup();
      const after = await readStorageDiskStatus(directory);
      if (after && after.availableBytes < minimumBytes) {
        const message = `[BAIDU_NETDISK_DISK_FULL] 百度网盘无法继续下载：素材盘空间不足（${directory}，剩余 ${(after.availableBytes / 1024 ** 3).toFixed(2)} GB）。已按仅保护正在使用素材的规则尝试清理，请释放本地磁盘空间或更换素材目录后重试。`;
        throw new Error(message);
      }
    }
  }
}

let baiduRiskBlockedUntil = 0;

function runBaiduCdpOperationExclusive<T>(label: string, operation: () => Promise<T>): Promise<T> {
  queuedBaiduCdpOperations += 1;
  const queuePosition = queuedBaiduCdpOperations;
  if (queuePosition > 1) {
    baiduNetdiskLogger("netdisk").info("Netdisk operation queued", {
      action: label,
      ahead: queuePosition - 1,
    });
  }

  const previous = baiduCdpOperationTail;
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      baiduNetdiskLogger("netdisk").info("Netdisk operation started", { action: label });
      try {
        if (Date.now() < baiduRiskBlockedUntil) {
          throw new Error("[BAIDU_NETDISK_RISK_CONTROL] 百度网盘自动操作暂停中，请在客户端完成验证后稍后手动重试");
        }
        return await operation();
      } catch (error) {
        if (String(error).includes("BAIDU_NETDISK_RISK_CONTROL")) {
          // Preserve the first cooldown instead of extending it for every
          // queued cleanup/task that is rejected without issuing a request.
          if (Date.now() >= baiduRiskBlockedUntil) baiduRiskBlockedUntil = Date.now() + 60_000;
          baiduNetdiskLogger("netdisk").warn("Baidu risk control paused automatic operations", {
            action: label, blockedUntil: new Date(baiduRiskBlockedUntil).toISOString(),
          });
        }
        throw error;
      } finally {
        queuedBaiduCdpOperations = Math.max(0, queuedBaiduCdpOperations - 1);
        baiduNetdiskLogger("netdisk").info("Netdisk operation finished", { action: label });
      }
    });
  baiduCdpOperationTail = current.then(
    () => undefined,
    () => undefined,
  );
  return current;
}

function getStore() {
  if (!store) {
    store = createValidatedStore<BaiduNetdiskStore>({
      name: "baidu-netdisk-config",
      defaults: {
        config: defaultBaiduNetdiskConfig,
      },
    });
  }

  return store;
}

function normalizeDebugPort(value: string | undefined) {
  const port = Number.parseInt(value ?? "", 10);

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return defaultBaiduNetdiskConfig.debugPort;
  }

  return String(port);
}

function normalizeConfig(
  config: Partial<BaiduNetdiskConfig> & Record<string, string | undefined>,
): BaiduNetdiskConfig {
  return {
    debugPort: normalizeDebugPort(config.debugPort),
    executablePath: config.executablePath?.trim().replace(/^"(.*)"$/, "$1").trim() ?? "",
  };
}

function readConfig() {
  return normalizeConfig(getStore().get("config"));
}

function writeConfig(config: BaiduNetdiskConfig) {
  getStore().set("config", config);
}

function configPath() {
  return getStore().path;
}

function getDownloadRecordsRepository() {
  if (!downloadRecordsRepository) {
    downloadRecordsRepository = new BaiduNetdiskDownloadRecordsRepository();
  }

  return downloadRecordsRepository;
}

function readDownloadRecords() {
  return getDownloadRecordsRepository().list();
}

function upsertDownloadRecord(record: BaiduNetdiskDownloadRecord): BaiduNetdiskDownloadRecord {
  const nextRecord = getDownloadRecordsRepository().upsert(record);
  broadcastDownloadRecordsChanged();
  return nextRecord;
}

function createRecordId(shareKey: string, resourceName: string) {
  return createHash("sha1")
    .update(`${shareKey}\n${resourceName.trim()}`)
    .digest("hex")
    .slice(0, 16);
}

function trimShareLink(value: string) {
  return value.replace(/[),，。；;、\]]+$/g, "");
}

function sanitizeWindowsName(value: string) {
  return safeFileName(value, { fallback: "百度网盘分享", replacement: "_" });
}

function shareKeyFromText(shareText: string) {
  const link = trimShareLink(
    shareText.match(/https?:\/\/pan\.baidu\.com\/s\/[^\s"'<>]+/)?.[0] ?? "",
  );

  if (!link) {
    throw new Error("分享文本中没有找到百度网盘链接");
  }

  try {
    const url = new URL(link);
    const pwd =
      url.searchParams.get("pwd") ??
      shareText.match(/(?:提取码|密码|pwd)[:：\s]*([a-zA-Z0-9]{4})/)?.[1];
    if (!pwd) {
      throw new Error("分享文本中没有找到提取码");
    }

    return [url.origin.toLowerCase(), url.pathname.replace(/\/+$/, ""), pwd.toLowerCase()]
      .join("|");
  } catch (error) {
    if (error instanceof Error && error.message.includes("提取码")) {
      throw error;
    }
    throw Object.assign(new Error("分享文本中的百度网盘链接格式不正确"), { cause: error });
  }
}

function baiduTemporaryDownloadRoot() {
  const { localMaterialRoot } = resolveGlobalPlatformDirectories("baidu-netdisk", {
    runDataDir: resolveFromAppRoot(".drama-runs/baidu-netdisk"),
    localMaterialRoot: defaultBaiduNetdiskDownloadDir,
  });
  return localMaterialRoot;
}

function uniqueBaiduDownloadDir(resourceName: string, shareKey: string) {
  const safeName = Array.from(
    resourceName,
    (character) => character.charCodeAt(0) <= 0x1f || '<>:"/\\|?*'.includes(character)
      ? "_"
      : character,
  )
    .join("")
    .trim() || "资源";
  const suffix = createHash("sha1").update(shareKey).digest("hex").slice(0, 10);
  return path.join(baiduTemporaryDownloadRoot(), `${safeName}__${suffix}`);
}

export function kuaishouRecreationMaterialRoot() {
  return path.join(defaultBaiduNetdiskDownloadDir, "快手_二创素材");
}

export async function uploadKuaishouRecreationVersion(options: {
  createShare?: boolean;
  createFileShares?: boolean;
  localDirectory: string; remoteDirectory: string; signal?: AbortSignal;
  preferredRemoteDirectory?: string;
  onRemoteDirectorySelected?: (directory: string) => void;
  verifiedFiles?: import("@dramabridge/baidu-netdisk-automation").RemoteVerifiedFile[];
  reuseSource?: {
    remoteDirectory: string;
    verifiedFiles?: import("@dramabridge/baidu-netdisk-automation").RemoteVerifiedFile[];
  };
  onFileVerified?: (file: import("@dramabridge/baidu-netdisk-automation").RemoteVerifiedFile) => void;
  onProgress?: (message: string) => void;
}) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsersPath();
  const { uploadBaiduNetdiskDirectory } = await import("@dramabridge/baidu-netdisk-automation");
  return runBaiduCdpOperationExclusive("上传快手二创版本", () => uploadBaiduNetdiskDirectory({
    ...options, port: cdpPort(readConfig()),
    onProgress: (message) => {
      if (message.startsWith("上传阶段统计：")) baiduNetdiskLogger("upload").info(message);
      // Optional cleanup can fail after a valid share already exists. Retain
      // that result while still pausing subsequent cloud operations globally.
      if (message.includes("BAIDU_NETDISK_RISK_CONTROL")) {
        baiduRiskBlockedUntil = Math.max(baiduRiskBlockedUntil, Date.now() + 60_000);
        baiduNetdiskLogger("netdisk").warn("Upload succeeded; remote cleanup requires identity verification", { message });
      } else if (message.includes("BAIDU_NETDISK_IDENTITY_VERIFICATION")) {
        baiduNetdiskLogger("netdisk").warn("Upload succeeded; legacy cleanup deferred without pausing other uploads", { message });
      }
      options.onProgress?.(message);
    },
  }));
}

function assertDisposableBaiduDownloadDir(downloadDir: string) {
  const target = path.resolve(downloadDir);
  // Keep legacy Downloads tasks cleanable while new tasks stage beside materials.
  const withinTemporaryRoot = [defaultBaiduNetdiskDownloadDir, baiduTemporaryDownloadRoot(),
    path.join(baiduTemporaryDownloadRoot(), ".baidu-downloads")].some(root => {
    const relative = path.relative(path.resolve(root), target);
    return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
  });

  if (
    !withinTemporaryRoot
    || !/__[\da-f]{10}$/i.test(path.basename(target))
  ) {
    throw new Error(`拒绝清理非独立百度下载目录：${target}`);
  }
}

async function cleanupBaiduNetdiskDownloadArtifacts(options: {
  downloadDir: string;
  targetName: string;
  port: number;
  preserveLocalFiles?: boolean;
}) {
  try {
    assertDisposableBaiduDownloadDir(options.downloadDir);
  } catch (error) {
    baiduNetdiskLogger("storage").warn("Skipped unsafe temporary directory cleanup", { error });
    return false;
  }

  const { controlBaiduNetdiskDownloadTask } = await importBaiduNetdiskDownloadRuntimePackage();
  let cleanupAttemptCount = 0;
  try {
    const confirmed = await runBaiduCdpOperationExclusive(`清理百度下载任务：${options.targetName}`, () =>
      controlBaiduNetdiskDownloadTask({
        port: options.port,
        targetName: options.targetName,
        action: "delete",
        expectedDownloadRoot: options.downloadDir,
        matchAllInDownloadRoot: true,
      }),
    );
    if (!confirmed) throw new Error("百度客户端下载任务删除未确认，保留临时文件供后续恢复");
    cleanupAttemptCount += 1;
  } catch (error) {
    baiduNetdiskLogger("download").warn("Baidu download task cleanup could not be confirmed", { error });
    // A native task may still be writing to this directory. Never remove its
    // files until client-side cancellation has been confirmed.
    return false;
  }
  baiduNetdiskLogger("download").info("Baidu download task cleanup completed", {
    resourceName: options.targetName,
    cleanupAttemptCount,
  });

  if (options.preserveLocalFiles) return true;

  try {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        rm(options.downloadDir, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 500,
        }),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error("清理临时下载目录等待超过 30 秒")),
            30_000,
          );
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    baiduNetdiskLogger("storage").info("Temporary download directory cleaned", { path: options.downloadDir });
  } catch (error) {
    baiduNetdiskLogger("storage").warn("Temporary download directory cleanup failed", {
      path: options.downloadDir,
      error,
    });
  }
  return true;
}

async function cleanupRecordedRemoteTransfer(
  record: BaiduNetdiskDownloadRecord,
  port: number,
  reason: string,
) {
  if (
    !record.remoteCleanupPending
    || !record.remoteTransferOwned
    || !record.remoteTransferPath
    || !record.remoteTransferFsId
  ) {
    return record;
  }

  const cleanupLogger = baiduNetdiskLogger("storage", {
    resourceName: record.resourceName,
    remoteTransferPath: record.remoteTransferPath,
  });
  try {
    const runtime = await importBaiduNetdiskDownloadRuntimePackage();
    await runBaiduCdpOperationExclusive(`清理网盘中转目录：${record.resourceName}`, () =>
      runtime.deleteBaiduNetdiskTemporaryTransfer({
        port,
        shareText: record.shareText,
        path: record.remoteTransferPath!,
        fsId: record.remoteTransferFsId!,
      }),
    );
    cleanupLogger.info("Remote transfer directory cleanup completed", { reason });
    return upsertDownloadRecord({
      ...record,
      remoteCleanupPending: false,
      remoteCleanupError: undefined,
    });
  } catch (error) {
    const cleanupError = readableError(error);
    cleanupLogger.warn("Remote transfer directory cleanup failed; retained as pending cleanup task", {
      reason,
      error: cleanupError,
    });
    return upsertDownloadRecord({
      ...record,
      remoteCleanupPending: true,
      remoteCleanupError: cleanupError,
    });
  }
}

let remoteCleanupRecovery: Promise<void> | null = null;

function recoverPendingRemoteTransferCleanups() {
  if (remoteCleanupRecovery) return remoteCleanupRecovery;
  const pendingRecords = getDownloadRecordsRepository()
    .list(1000)
    .filter((record) => record.remoteCleanupPending && record.remoteTransferOwned);
  if (pendingRecords.length === 0) return Promise.resolve();

  remoteCleanupRecovery = (async () => {
    const port = cdpPort(readConfig());
    await startCdp(false);
    for (const pendingRecord of pendingRecords) {
      if (activeDownloadOperations.has(pendingRecord.id)) continue;
      const stopped = await cleanupBaiduNetdiskDownloadArtifacts({
        downloadDir: pendingRecord.downloadDir,
        targetName: pendingRecord.resourceName,
        port,
      });
      if (!stopped) continue;
      const recovered = await cleanupRecordedRemoteTransfer(
        pendingRecord,
        port,
        "应用启动恢复",
      );
      if (pendingRecord.state === "downloading") {
        upsertDownloadRecord({
          ...recovered,
          state: "failed",
          error: recovered.remoteCleanupPending
            ? "上次运行异常中断；网盘中转目录仍待清理"
            : "上次运行异常中断；网盘中转目录已清理",
        });
      }
    }
  })()
    .catch((error) => {
      baiduNetdiskLogger("storage").warn("Failed to recover remote transfer directory cleanup on startup", { error });
    })
    .finally(() => {
      remoteCleanupRecovery = null;
    });
  return remoteCleanupRecovery;
}

function normalizeEnsureDownloadRequest(
  request: BaiduNetdiskEnsureDownloadedRequest,
): BaiduNetdiskEnsureDownloadedRequest {
  const shareText = request.shareText.trim();
  const resourceName = sanitizeWindowsName(request.resourceName);
  const localEpisodeVideoRoot = request.localEpisodeVideoRoot.trim();
  const episodeCount = Number(request.episodeCount);
  const episodeDownloadLimit = request.episodeDownloadLimit === undefined
    ? undefined
    : Number(request.episodeDownloadLimit);
  if (request.episodeDownloadNumbers !== undefined && (!Array.isArray(request.episodeDownloadNumbers)
    || !request.episodeDownloadNumbers.length || episodeDownloadLimit !== undefined
    || new Set(request.episodeDownloadNumbers).size !== request.episodeDownloadNumbers.length
    || request.episodeDownloadNumbers.some(index => !Number.isSafeInteger(index) || index < 1 || index > episodeCount)))
    throw new Error("按集补传的集号无效");
  const inferEpisodeCount = request.inferEpisodeCount === true;
  const downloadEpisodeVideos = request.downloadEpisodeVideos !== false;

  if (!shareText) {
    throw new Error("百度网盘分享链接不能为空");
  }
  if (!resourceName) {
    throw new Error("百度网盘资源名称不能为空");
  }
  if (!localEpisodeVideoRoot) {
    throw new Error("本地剧集视频根目录不能为空");
  }
  if (
    (!Number.isInteger(episodeCount)
      || (downloadEpisodeVideos ? episodeCount <= 0 : episodeCount < 0))
    && !(downloadEpisodeVideos && inferEpisodeCount)
  ) {
    throw new Error("剧集数量必须是正整数，或启用自动识别集数");
  }
  if (
    episodeDownloadLimit !== undefined
    && (!Number.isInteger(episodeDownloadLimit) || episodeDownloadLimit <= 0)
  ) {
    throw new Error("仅下载前 X 集的集数必须是正整数");
  }

  return {
    shareText,
    resourceName,
    localEpisodeVideoRoot,
    episodeCount: Number.isInteger(episodeCount) && episodeCount >= 0
      ? episodeCount
      : undefined,
    episodeDownloadLimit,
    episodeDownloadNumbers: request.episodeDownloadNumbers,
    inferEpisodeCount,
    downloadEpisodeVideos,
    downloadAssetMaterials: request.downloadAssetMaterials,
    forceAssetDownload: request.forceAssetDownload,
    forceRedownload: request.forceRedownload === true,
    requireAllDiscoveredAssets: request.requireAllDiscoveredAssets,
    requiredOwnership: request.requiredOwnership,
    requiredOwnershipFiles: request.requiredOwnershipFiles,
    requiredPosterImages: request.requiredPosterImages,
    posterFallback: request.posterFallback
      ? {
          title: request.posterFallback.title?.trim() || resourceName,
          summary: request.posterFallback.summary?.trim() ?? "",
        }
      : undefined,
    requiredAiProductionProofFiles: request.requiredAiProductionProofFiles,
    requiredMetadataTextFiles: request.requiredMetadataTextFiles,
    mergeOwnershipMaterials: request.mergeOwnershipMaterials,
    requesterPlatform: request.requesterPlatform,
    timeoutMs: request.timeoutMs,
    videoTranscode: request.videoTranscode,
    signal: request.signal,
    onStableEpisodeFiles: request.onStableEpisodeFiles,
  };
}

function appVideoTranscodeQueue(concurrency: number) {
  const normalizedConcurrency = Math.max(1, Math.floor(concurrency) || 2);
  let queue = appVideoTranscodeQueues.get(normalizedConcurrency);
  if (!queue) {
    queue = new VideoTranscodeQueue({
      concurrency: normalizedConcurrency,
      onLog: baiduNetdiskLogger("download").callback("download"),
    });
    appVideoTranscodeQueues.set(normalizedConcurrency, queue);
  }
  return queue;
}

function withAppVideoTranscode(
  request: BaiduNetdiskEnsureDownloadedRequest,
): BaiduNetdiskEnsureDownloadedRequest {
  const settings = request.videoTranscode;
  if (!settings) return request;

  const maxFileBytes = Math.max(1, settings.maxFileMegabytes) * 1_000_000;
  const targetFileBytes = Math.max(1, settings.targetFileMegabytes) * 1_000_000;
  if (targetFileBytes >= maxFileBytes) {
    throw new Error("百度应用测试转码目标体积必须小于触发体积");
  }
  const queue = appVideoTranscodeQueue(settings.concurrency);
  const cacheRootDir = path.join(
    resolveFromAppRoot(settings.runDataDir),
    "media-cache",
    "video-transcodes",
  );
  return {
    ...request,
    onStableEpisodeFiles: (files) => {
      for (const file of files) {
        if (file.size <= maxFileBytes) continue;
        baiduNetdiskLogger("download").info("Video exceeded size limit and was added to transcode queue", {
          episode: file.index,
          size: file.size,
          maxFileBytes,
        });
        void queue.add({
          inputFile: file.file,
          cacheRootDir,
          policy: {
            maxFileBytes,
            targetFileBytes,
            audioBitrateKbps: 128,
            threadsPerJob: Math.max(1, Math.floor(settings.threadsPerJob) || 2),
          },
          replaceSource: true,
        }).catch((error) => {
          baiduNetdiskLogger("download").error("Video transcoding failed during download", {
            episode: file.index,
            error,
          });
        });
      }
    },
  };
}

function playletDir(root: string, resourceName: string) {
  return path.join(root, resourceName);
}

function cdpPort(config = readConfig()) {
  return Number.parseInt(config.debugPort, 10);
}

async function importBaiduNetdiskRuntimePackage() {
  // Playwright caches its browser directory on first import, including CDP-only use.
  process.env.PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsersPath();
  const runtime = await import("@dramabridge/baidu-netdisk-automation") as {
    findBaiduNetdiskExecutable: (explicitPath?: string) => Promise<string>;
    configureBaiduNetdiskAutomationLogging: (options: {
      logFilePath: string;
      retentionDays?: number;
    }) => void;
    checkBaiduNetdiskCdpStatus: (options: {
      port: number;
      executablePath?: string;
    }) => Promise<BaiduNetdiskCdpStatus>;
    startBaiduNetdiskCdp: (options: {
      port: number;
      executablePath?: string;
      restart?: boolean;
      launcherCacheDir?: string;
    }) => Promise<BaiduNetdiskLaunchResult>;
  };
  runtime.configureBaiduNetdiskAutomationLogging({
    logFilePath: baiduNetdiskLogFilePath(),
    retentionDays: 3,
  });
  return runtime;
}

async function importBaiduNetdiskDownloadRuntimePackage() {
  process.env.PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsersPath();
  const runtime = await import("@dramabridge/baidu-netdisk-automation/download-baidu-folder") as {
    configureBaiduNetdiskAutomationLogging: (options: {
      logFilePath: string;
      retentionDays?: number;
    }) => void;
    downloadBaiduNetdiskShare: (options: {
      shareText: string;
      resourceName?: string;
      expectedEpisodeCount?: number;
      episodeDownloadLimit?: number;
      episodeDownloadNumbers?: number[];
      inferEpisodeCount?: boolean;
      expectedOwnershipCounts?: {
        minimumImages?: number;
        minimumJianyingImages?: number;
      };
      expectedOwnershipFiles?: number;
      expectedPosterImages?: number;
      expectedAiProductionProofFiles?: number;
      expectedMetadataTextFiles?: number;
      downloadEpisodeVideos?: boolean;
      downloadAssetMaterials?: boolean;
      requireAllDiscoveredAssets?: boolean;
      port: number;
      downloadDir: string;
      signal?: AbortSignal;
      onTemporaryTransferCreated?: (transfer: {
        path: string;
        fsId: number | string;
        createdByAutomation: true;
      }) => void | Promise<void>;
      selectEpisodeFiles?: (request: {
        resourceName: string;
        expectedEpisodeCount?: number;
        candidates: Array<{
          id: number;
          index?: number;
          name: string;
          path: string;
          size?: number;
        }>;
      }) => Promise<Array<{ path: string; index: number }>>;
    }) => Promise<Omit<BaiduNetdiskShareDownloadResult, "downloadDir">>;
    getBaiduNetdiskDownloadTaskStatus: (options: { port: number; targetName: string; expectedDownloadRoot?: string; targetNames?: string[] }) => Promise<{
      found: boolean;
      name?: string;
      localPath?: string;
      status?: string;
      size?: number;
      finishSize?: number;
      rate?: string;
      completed: boolean;
      tasks: string[];
    }>;
    controlBaiduNetdiskDownloadTask: (options: {
      port: number;
      targetName: string;
      action: "pause" | "resume" | "delete";
      expectedDownloadRoot?: string;
      matchAllInDownloadRoot?: boolean;
    }) => Promise<boolean>;
    deleteBaiduNetdiskTemporaryTransfer: (options: {
      port?: number;
      shareText: string;
      path: string;
      fsId: number | string;
    }) => Promise<void>;
    deleteBaiduNetdiskPlayletDirectory: (options: {
      port?: number;
      shareText: string;
      path: string;
      fsId: number | string;
    }) => Promise<void>;
  };
  runtime.configureBaiduNetdiskAutomationLogging({
    logFilePath: baiduNetdiskLogFilePath(),
    retentionDays: 3,
  });
  return runtime;
}

let cachedStatus: { key: string; read: () => Promise<BaiduNetdiskCdpStatus> } | undefined;
async function status() {
  const config = readConfig();
  const key = JSON.stringify([config.debugPort, config.executablePath]);
  if (!cachedStatus || cachedStatus.key !== key) cachedStatus = { key, read: createAsyncCache(async () => {
    const { checkBaiduNetdiskCdpStatus } = await importBaiduNetdiskRuntimePackage();
    return checkBaiduNetdiskCdpStatus({ port: cdpPort(config), executablePath: config.executablePath || undefined });
  }, 2_000) };
  return cachedStatus.read();
}

async function controlDownloadTask(targetName: string, action: "pause" | "resume" | "delete") {
  const config = readConfig();
  const runtime = await importBaiduNetdiskDownloadRuntimePackage();
  const result = await runtime.controlBaiduNetdiskDownloadTask({ port: cdpPort(config), targetName, action });
  if (action === "delete") clearDownloadRecords();
  return result;
}

let pendingCdpStart: ReturnType<typeof startCdpOnce> | undefined;

function startCdp(restart: boolean) {
  // Startup, the connection dialog and external API share the same client.
  // Overlapping launches can otherwise terminate each other's new process.
  if (pendingCdpStart) return pendingCdpStart;
  pendingCdpStart = startCdpOnce(restart).finally(() => { pendingCdpStart = undefined; });
  return pendingCdpStart;
}

async function startCdpOnce(restart: boolean) {
  const config = readConfig();
  const { startBaiduNetdiskCdp } = await importBaiduNetdiskRuntimePackage();

  cachedStatus = undefined;
  return startBaiduNetdiskCdp({
    port: cdpPort(config),
    executablePath: config.executablePath || undefined,
    restart,
    // Client runtime files belong to app data, independently of the material disk.
    // Keep the Mac client profile stable across task/run-data directory changes.
    launcherCacheDir: process.platform === "darwin" ? undefined : path.join(app.getPath("userData"), "baidu-netdisk", "cdp-launchers"),
  }).finally(() => { cachedStatus = undefined; });
}

export async function ensureBaiduNetdiskCdpReadyOnStartup() {
  const currentStatus = await status();

  if (currentStatus.ready) {
    return {
      action: "none" as const,
      status: currentStatus,
    };
  }

  if (!currentStatus.supported) {
    return {
      action: "unsupported" as const,
      status: currentStatus,
    };
  }

  const launchResult = await startCdp(currentStatus.appRunning);

  return {
    action: currentStatus.appRunning ? ("restart" as const) : ("start" as const),
    status: launchResult.status,
    launchResult,
  };
}

function normalizeShareText(request: BaiduNetdiskShareDownloadRequest | undefined) {
  const shareText = request?.shareText?.trim();

  if (!shareText) {
    throw new Error("请先粘贴包含百度网盘链接和提取码的分享文本");
  }

  return shareText;
}

async function downloadShare(request?: BaiduNetdiskShareDownloadRequest) {
  const shareText = normalizeShareText(request);
  const config = readConfig();
  const { downloadBaiduNetdiskShare } = await importBaiduNetdiskDownloadRuntimePackage();
  const shareKey = shareKeyFromText(shareText);
  const recordId = createRecordId(shareKey, shareKey);
  const now = new Date().toISOString();
  const record = upsertDownloadRecord({
    id: recordId,
    shareKey,
    shareText,
    resourceName: "百度网盘分享",
    downloadDir: defaultBaiduNetdiskDownloadDir,
    state: "pending",
    skippedExisting: false,
    createdAt: readDownloadRecords().find((item) => item.id === recordId)?.createdAt ?? now,
    updatedAt: now,
    startedAt: now,
  });

  let result: Omit<BaiduNetdiskShareDownloadResult, "downloadDir">;

  try {
    await runDiskCleanup();
    await ensureDownloadDiskSpace([defaultBaiduNetdiskDownloadDir]);
    result = await runBaiduCdpOperationExclusive("手动下载百度网盘分享", () =>
      downloadBaiduNetdiskShare({
        shareText,
        port: cdpPort(config),
        downloadDir: defaultBaiduNetdiskDownloadDir,
        selectEpisodeFiles: (selectionRequest) => selectBaiduEpisodePathsWithAi({
          client: createConfiguredAiClient(),
          ...selectionRequest,
        }),
      }),
    );
  } catch (error) {
    // Persist this cause on the download record and propagate it to the
    // platform task's failure feedback; no modal interrupts other tasks.
    const message = baiduDownloadFailureReason(readableError(error));
    upsertDownloadRecord({
      ...record,
      state: "failed",
      error: message,
    });
    throw Object.assign(new Error(message), { cause: error });
  }

  const state: BaiduNetdiskDownloadState =
    result.completed || result.skippedExisting ? "completed" : "downloading";
  upsertDownloadRecord({
    ...record,
    resourceName: result.share.name,
    downloadDir: defaultBaiduNetdiskDownloadDir,
    localPath: result.localPath,
    state,
    skippedExisting: result.skippedExisting,
    error: undefined,
    completedAt: state === "completed" ? new Date().toISOString() : undefined,
  });

  return {
    ...result,
    downloadDir: defaultBaiduNetdiskDownloadDir,
  } satisfies BaiduNetdiskShareDownloadResult;
}

export async function ensureBaiduNetdiskShareDownloaded(
  request: BaiduNetdiskEnsureDownloadedRequest,
): Promise<BaiduNetdiskDownloadRecord> {
  await recoverPendingRemoteTransferCleanups();
  const normalizedRequest = normalizeEnsureDownloadRequest(request);
  const requestLogger = baiduNetdiskLogger("netdisk", {
    requesterPlatform: normalizedRequest.requesterPlatform,
    resourceName: normalizedRequest.resourceName,
  });
  const shareKey = shareKeyFromText(normalizedRequest.shareText);
  const id = ensureDownloadRecordId(normalizedRequest);
  const localPath = playletDir(
    normalizedRequest.localEpisodeVideoRoot,
    normalizedRequest.resourceName,
  );
  startDiskCleanupMonitor();
  const activeOperation = activeDownloadOperations.get(id);

  if (normalizedRequest.forceRedownload && [...activeDownloadOperations.values()].some(
    operation => normalizedPathKey(operation.localPath) === normalizedPathKey(localPath),
  )) {
    throw new Error("该剧仍有正在执行的下载任务，请等待完成或停止原任务后再重新下载");
  }

  const materialKey = normalizedPathKey(localPath);
  sessionMaterialPaths.set(materialKey, (sessionMaterialPaths.get(materialKey) ?? 0) + 1);
  const protectResult = (record: BaiduNetdiskDownloadRecord) => {
    const resource = attachLocalMaterialRelease(record, () => releaseSessionMaterial(localPath));
    if (!normalizedRequest.requesterPlatform || normalizedRequest.requesterPlatform === "external-api") {
      releaseLocalMaterial(resource); // Standalone downloads have no active downstream upload.
    }
    return resource;
  };
  if (activeOperation) {
    if (normalizedRequest.onStableEpisodeFiles) {
      activeOperation.stableEpisodeFilesListeners.add(normalizedRequest.onStableEpisodeFiles);
      requestLogger.info("Material processor attached to ongoing download task");
    }
    return activeOperation.promise.then(protectResult)
      .catch(error => { releaseSessionMaterial(localPath); throw error; });
  }

  const localPathKey = normalizedPathKey(localPath);
  pendingDownloadPaths.add(localPathKey);
  try {
    await runDiskCleanup([localPath]);
  } catch (error) {
    releaseSessionMaterial(localPath);
    throw error;
  } finally {
    pendingDownloadPaths.delete(localPathKey);
  }

  const stableEpisodeFilesListeners = new Set<StableEpisodeFilesListener>();
  if (normalizedRequest.onStableEpisodeFiles) {
    stableEpisodeFilesListeners.add(normalizedRequest.onStableEpisodeFiles);
  }
  const requestWithListenerBroadcast: BaiduNetdiskEnsureDownloadedRequest = {
    ...normalizedRequest,
    onStableEpisodeFiles: (files) => {
      if (stableEpisodeFilesListeners.size > 0) {
        requestLogger.info("Material processor notified", {
          episodes: files.map((file) => file.index),
        });
      }
      for (const listener of stableEpisodeFilesListeners) {
        try {
          listener(files);
        } catch (error) {
          requestLogger.warn("Material processor failed to receive stable episode files", { error });
        }
      }
    },
  };
  const promise = ensureBaiduNetdiskShareDownloadedOnce(
    id,
    shareKey,
    requestWithListenerBroadcast,
  ).catch(error => {
    releaseSessionMaterial(localPath);
    throw error;
  }).finally(() => {
    activeDownloadOperations.delete(id);
  });
  activeDownloadOperations.set(id, { promise, stableEpisodeFilesListeners, localPath });

  return promise.then(protectResult);
}

function ensureDownloadRecordId(request: BaiduNetdiskEnsureDownloadedRequest) {
  let name = request.episodeDownloadLimit ? `${request.resourceName}\nlimit=${request.episodeDownloadLimit}` : request.resourceName;
  if (request.episodeDownloadNumbers) name += `\nepisodes=${[...request.episodeDownloadNumbers].sort((a, b) => a - b).join(",")}`;
  if (request.requesterPlatform === "external-api") name = `external-api\n${name}`;
  if (request.requesterPlatform === "kuaishou-drama-recreation") name = `kuaishou-drama-recreation\n${name}`;
  return createRecordId(shareKeyFromText(request.shareText), name);
}

export function getExternalBaiduNetdiskDownloadRecord(request: { shareText: string; resourceName: string }, requesterPlatform = "external-api") {
  return getDownloadRecordsRepository().findById(ensureDownloadRecordId({ ...request,
    requesterPlatform, localEpisodeVideoRoot: "" }));
}

export function findKuaishouRecreationDownloadedSource(task: { shareText: string; originalTitle: string; downloadCount: number }) {
  return getDownloadRecordsRepository().findById(ensureDownloadRecordId({
    shareText: task.shareText, resourceName: task.originalTitle, episodeDownloadLimit: task.downloadCount,
    requesterPlatform: "kuaishou-drama-recreation", localEpisodeVideoRoot: "",
  }))?.localPath;
}

export const getBaiduNetdiskApiStatus = () => status();
export const startBaiduNetdiskApiCdp = () => startCdp(false);

export async function controlExternalBaiduNetdiskDownload(request: { shareText: string; resourceName: string }, action: "pause" | "resume", requesterPlatform = "external-api") {
  const record = getExternalBaiduNetdiskDownloadRecord(request, requesterPlatform);
  if (!record) throw new Error("下载尚未开始，暂时无法控制");
  const runtime = await importBaiduNetdiskDownloadRuntimePackage();
  return runBaiduCdpOperationExclusive(`external-api:${action}`, () => runtime.controlBaiduNetdiskDownloadTask({
    port: cdpPort(), targetName: record.resourceName, action, expectedDownloadRoot: record.downloadDir,
  }));
}

async function ensureBaiduNetdiskShareDownloadedOnce(
  id: string,
  shareKey: string,
  request: BaiduNetdiskEnsureDownloadedRequest,
): Promise<BaiduNetdiskDownloadRecord> {
  const baseDownloadDir = request.requesterPlatform === "kuaishou-drama-recreation"
    ? path.join(kuaishouRecreationMaterialRoot(), request.resourceName, "临时下载", path.basename(uniqueBaiduDownloadDir(request.resourceName, shareKey)))
    : uniqueBaiduDownloadDir(request.resourceName, shareKey);
  const uniqueDownloadDir = request.requesterPlatform === "external-api"
    ? path.join(path.dirname(baseDownloadDir), BAIDU_NETDISK_EXTERNAL_DIRECTORY, path.basename(baseDownloadDir))
    : baseDownloadDir;
  const config = readConfig();
  const timeoutMs = request.timeoutMs ?? getConfiguredBaiduNetdiskDownloadTimeoutMs();
  const port = cdpPort(config);
  const existingRecord = readDownloadRecords().find((record) => record.id === id);
  if (existingRecord?.remoteCleanupPending) {
    throw new Error(
      `上一次任务的网盘中转目录仍待清理：${existingRecord.remoteTransferPath || "未知路径"}。` +
        "系统已停止创建新的中转目录，请确认百度网盘在线后重试",
    );
  }
  const localPath = playletDir(request.localEpisodeVideoRoot, request.resourceName);
  const now = new Date().toISOString();
  let record = upsertDownloadRecord({
    id,
    shareKey,
    shareText: request.shareText,
    resourceName: request.resourceName,
    localEpisodeVideoRoot: request.localEpisodeVideoRoot,
    episodeCount: request.episodeCount,
    downloadDir: uniqueDownloadDir,
    localPath,
    state: existingRecord?.state ?? "pending",
    skippedExisting: existingRecord?.skippedExisting ?? false,
    error: undefined,
    createdAt: existingRecord?.createdAt ?? now,
    updatedAt: now,
    startedAt: existingRecord?.startedAt,
    completedAt: existingRecord?.completedAt,
    remoteTransferPath: existingRecord?.remoteTransferPath,
    remoteTransferFsId: existingRecord?.remoteTransferFsId,
    remoteTransferOwned: existingRecord?.remoteTransferOwned,
    remoteCleanupPending: existingRecord?.remoteCleanupPending,
    remoteCleanupError: existingRecord?.remoteCleanupError,
    remoteResourcePath: existingRecord?.remoteResourcePath,
    remoteResourceFsId: existingRecord?.remoteResourceFsId,
    remoteResourceCleanupCompletedAt: existingRecord?.remoteResourceCleanupCompletedAt,
    remoteResourceCleanupError: existingRecord?.remoteResourceCleanupError,
  });

  record = upsertDownloadRecord({
    ...record,
    state: "downloading",
    skippedExisting: false,
    progressPercent: 0,
    transferredBytes: 0,
    totalBytes: undefined,
    speedText: undefined,
    nativeStatus: undefined,
    error: undefined,
    startedAt: new Date().toISOString(),
    completedAt: undefined,
  });
  let downloadArtifactsCleaned = false;

  try {
    const {
      downloadBaiduNetdiskShare,
      getBaiduNetdiskDownloadTaskStatus,
      controlBaiduNetdiskDownloadTask,
    } = await importBaiduNetdiskDownloadRuntimePackage();
    if (request.forceRedownload) {
      assertDisposableBaiduDownloadDir(uniqueDownloadDir);
      await resetLocalResourceForRedownload({
        localRoot: request.localEpisodeVideoRoot,
        resourceName: request.resourceName,
        downloadDir: uniqueDownloadDir,
        cancelDownloads: async () => {
          request.signal?.throwIfAborted();
          await startCdp(false);
          const confirmed = await cleanupBaiduNetdiskDownloadArtifacts({
            downloadDir: uniqueDownloadDir,
            targetName: request.resourceName,
            port,
            preserveLocalFiles: true,
          });
          if (!confirmed) throw new Error("重新下载前未能确认旧下载任务已清理，请检查百度网盘客户端后重试");
          request.signal?.throwIfAborted();
        },
      });
      baiduNetdiskLogger("download", {
        requesterPlatform: request.requesterPlatform,
        resourceName: request.resourceName,
      }).info("已清理该剧本地素材和临时下载文件，开始重新下载");
    }
    let lastDiskCheckAt = 0;
    const runDownload = () => ensureBaiduNetdiskEpisodeVideos({
      shareText: request.shareText,
      resourceName: request.resourceName,
      localEpisodeVideoRoot: request.localEpisodeVideoRoot,
      episodeCount: request.episodeCount,
      episodeDownloadLimit: request.episodeDownloadLimit,
      episodeDownloadNumbers: request.episodeDownloadNumbers,
      downloadEpisodeVideos: request.downloadEpisodeVideos,
      downloadAssetMaterials: request.downloadAssetMaterials,
      inferEpisodeCount: request.inferEpisodeCount,
      forceAssetDownload: request.forceAssetDownload,
      requireAllDiscoveredAssets: request.requireAllDiscoveredAssets,
      requiredOwnership: request.requiredOwnership,
      requiredOwnershipFiles: request.requiredOwnershipFiles,
      requiredPosterImages: request.requiredPosterImages,
      requiredAiProductionProofFiles: request.requiredAiProductionProofFiles,
      requiredMetadataTextFiles: request.requiredMetadataTextFiles,
      mergeOwnershipMaterials: request.mergeOwnershipMaterials,
      timeoutMs,
      pollIntervalMs: request.pollIntervalMs,
      downloadDir: uniqueDownloadDir,
      sourceLocalPath: request.forceRedownload ? undefined : existingRecord?.localPath,
      downloadTaskName: existingRecord?.resourceName,
      downloadShare: async (downloadRequest) => {
        await ensureDownloadDiskSpace([uniqueDownloadDir, request.localEpisodeVideoRoot]);
        const downloadResult = await runBaiduCdpOperationExclusive(downloadRequest.resourceName, () =>
          downloadBaiduNetdiskShare({
            shareText: downloadRequest.shareText,
            resourceName: downloadRequest.resourceName,
            expectedEpisodeCount: downloadRequest.expectedEpisodeCount,
            episodeDownloadLimit: downloadRequest.episodeDownloadLimit,
            episodeDownloadNumbers: downloadRequest.episodeDownloadNumbers,
            inferEpisodeCount: downloadRequest.inferEpisodeCount,
            expectedOwnershipCounts: downloadRequest.expectedOwnershipCounts,
            expectedOwnershipFiles: downloadRequest.expectedOwnershipFiles,
            expectedPosterImages: downloadRequest.expectedPosterImages,
            expectedAiProductionProofFiles: downloadRequest.expectedAiProductionProofFiles,
            expectedMetadataTextFiles: downloadRequest.expectedMetadataTextFiles,
            downloadEpisodeVideos: downloadRequest.downloadEpisodeVideos,
            downloadAssetMaterials: downloadRequest.downloadAssetMaterials,
            requireAllDiscoveredAssets: downloadRequest.requireAllDiscoveredAssets,
            port,
            downloadDir: downloadRequest.downloadDir,
            signal: request.signal,
            selectEpisodeFiles: (selectionRequest) => selectBaiduEpisodePathsWithAi({
              client: createConfiguredAiClient(),
              ...selectionRequest,
            }),
            onTemporaryTransferCreated: (transfer) => {
              record = upsertDownloadRecord({
                ...record,
                remoteTransferPath: transfer.path,
                remoteTransferFsId: String(transfer.fsId),
                remoteTransferOwned: transfer.createdByAutomation,
                remoteCleanupPending: transfer.createdByAutomation,
                remoteCleanupError: undefined,
              });
              baiduNetdiskLogger("storage", {
                requesterPlatform: request.requesterPlatform,
                resourceName: request.resourceName,
              }).info("Recorded remote transfer directory created by software", {
                path: transfer.path,
              });
            },
          }),
        );
        if (downloadResult.remoteResourceRoot) {
          record = upsertDownloadRecord({
            ...record,
            remoteResourcePath: downloadResult.remoteResourceRoot.path,
            remoteResourceFsId: String(downloadResult.remoteResourceRoot.fsId),
            remoteResourceCleanupCompletedAt: undefined,
            remoteResourceCleanupError: undefined,
          });
        }
        return downloadResult;
      },
      getDownloadTaskStatus: (statusRequest) =>
        getBaiduNetdiskDownloadTaskStatus({
          port,
          targetName: statusRequest.targetName,
          targetNames: statusRequest.targetNames,
          expectedDownloadRoot: statusRequest.expectedDownloadRoot ?? uniqueDownloadDir,
        }),
      cancelDownloadTask: (cancelRequest) =>
        controlBaiduNetdiskDownloadTask({
          port,
          targetName: cancelRequest.targetName,
          action: "delete",
          expectedDownloadRoot: cancelRequest.downloadRoot,
        }).then(() => undefined),
      signal: request.signal,
      onStableEpisodeFiles: request.onStableEpisodeFiles,
      onLog: baiduNetdiskLogger("download", {
        requesterPlatform: request.requesterPlatform,
        resourceName: request.resourceName,
      }).callback("download"),
      onProgress: async (progress) => {
        if (Date.now() - lastDiskCheckAt >= 15_000 && (progress.phase === "downloading" || progress.phase === "download-submitted")) {
          lastDiskCheckAt = Date.now();
          await ensureDownloadDiskSpace([uniqueDownloadDir, request.localEpisodeVideoRoot], 256 * 1024 ** 2);
        }
        record = upsertDownloadRecord({
          ...record,
          downloadDir: progress.downloadRoot ?? record.downloadDir,
          localPath: progress.localPath ?? record.localPath,
          nativeStatus: progress.nativeStatus ?? record.nativeStatus,
          progressPercent: progress.progressPercent ?? record.progressPercent,
          transferredBytes: progress.transferredBytes ?? record.transferredBytes,
          totalBytes: progress.totalBytes ?? record.totalBytes,
          speedText: progress.speedText ?? record.speedText,
          skippedExisting: progress.skippedExisting ?? record.skippedExisting,
          state: progress.phase === "existing-complete" || progress.phase === "standardized"
            ? "completed"
            : "downloading",
          error: undefined,
        });
      },
    });
    let result;
    try {
      result = await runDownload();
    } catch (error) {
      const fallbackEnabled = isAiPosterFallbackEnabled();
      const missingPoster = request.requiredPosterImages
        && request.requiredPosterImages > 0
        && isRemoteMaterialValidationError(error, "poster");
      if (!fallbackEnabled || !missingPoster) throw error;

      const summary = request.posterFallback?.summary.trim();
      if (!summary) {
        throw Object.assign(
          new Error(`百度网盘未提供海报，AI 兜底生成需要任务返回剧目简介。原始错误：${readableError(error)}`),
          { cause: error },
        );
      }

      record = await cleanupRecordedRemoteTransfer(
        record,
        port,
        "AI 海报兜底重试前",
      );
      if (record.remoteCleanupPending) {
        throw Object.assign(
          new Error("旧网盘中转目录尚未清理，已停止创建新的中转目录；下次启动将自动重试清理"),
          { cause: error },
        );
      }

      const aiPosterLogger = baiduNetdiskLogger("ai-poster", {
        requesterPlatform: request.requesterPlatform,
        resourceName: request.resourceName,
      });
      aiPosterLogger.warn("Baidu Netdisk did not provide a poster; starting AI generation", {
        summaryLength: summary.length,
      });
      try {
        const poster = await ensureAiPoster({
          client: createConfiguredAiClient(),
          model: getConfiguredAiImageModel(),
          retryAttempts: getConfiguredAiCoverGenerationRetryAttempts(),
          localMaterialRoot: request.localEpisodeVideoRoot,
          resourceName: request.resourceName,
          title: request.posterFallback?.title || request.resourceName,
          summary,
          onLog: aiPosterLogger.callback("ai-poster"),
        });
        aiPosterLogger.info("AI poster ready; revalidating Baidu Netdisk resources", {
          file: poster.file,
          height: poster.height,
          reused: poster.reused,
          size: poster.size,
          width: poster.width,
        });
      } catch (generationError) {
        throw Object.assign(
          new Error(`百度网盘未提供海报，AI 兜底生成失败：${readableError(generationError)}`),
          { cause: generationError },
        );
      }
      result = await runDownload();
    }

    record = await cleanupRecordedRemoteTransfer(record, port, "本地下载及校验完成");
    const completedLocalPath = result.localPath || localPath;
    let materialFileModifiedTimes: Record<string, number> = {};
    const identities = getMaterialIdentityStore().get("directories")[normalizedPathKey(completedLocalPath)];
    if (identities?.length) {
      materialFileModifiedTimes = await matchMaterialFileIdentities(completedLocalPath, identities);
      baiduNetdiskLogger("storage").info("重下素材内容校验通过，可沿用旧上传断点", { path: completedLocalPath, matchedFiles: Object.keys(materialFileModifiedTimes).length });
    }
    const completedAt = new Date();
    await utimes(completedLocalPath, completedAt, completedAt).catch((error) => {
      baiduNetdiskLogger("storage").warn("Unable to refresh playlet directory retention time", {
        path: completedLocalPath,
        error,
      });
    });

    return Object.assign(upsertDownloadRecord({
      ...record,
      resourceName: request.resourceName,
      episodeCount: result.episodeCount,
      localPath: completedLocalPath,
      progressPercent: 100,
      state: "completed",
      skippedExisting: result.skippedExisting,
      error: undefined,
      completedAt: completedAt.toISOString(),
    }), { materialFileModifiedTimes });
  } catch (error) {
    // Persist this cause on the download record and propagate it to the
    // platform task's failure feedback; no modal interrupts other tasks.
    const message = baiduDownloadFailureReason(readableError(error));
    if (record.remoteCleanupPending) {
      const stopped = await cleanupBaiduNetdiskDownloadArtifacts({
        downloadDir: uniqueDownloadDir,
        targetName: request.resourceName,
        port,
        preserveLocalFiles: request.requesterPlatform === "kuaishou-drama-recreation",
      });
      downloadArtifactsCleaned = true;
      if (stopped) record = await cleanupRecordedRemoteTransfer(
        record,
        port,
        request.signal?.aborted ? "用户终止任务" : "任务失败",
      );
    }
    upsertDownloadRecord({
      ...record,
      state: "failed",
      error: message,
    });
    throw Object.assign(new Error(message), { cause: error });
  } finally {
    if (!downloadArtifactsCleaned) {
      // The caller may retry as soon as this operation settles. Cleanup must
      // finish first, otherwise an old attempt can delete the native download
      // task created by the next attempt for the same resource.
      await cleanupBaiduNetdiskDownloadArtifacts({
        downloadDir: uniqueDownloadDir,
        targetName: request.resourceName,
        port,
        preserveLocalFiles: request.requesterPlatform === "kuaishou-drama-recreation" && record.state !== "completed",
      }).catch((error) => {
        baiduNetdiskLogger("storage", {
          requesterPlatform: request.requesterPlatform,
          resourceName: request.resourceName,
        }).warn("Failed to cleanup downloaded temporary resources", { error });
      });
    }
  }
}

export async function cleanupBaiduNetdiskPlayletAfterTaskSuccess(
  resource: unknown,
): Promise<void> {
  if (resource && typeof resource === "object" && "localPath" in resource && typeof resource.localPath === "string") {
    releaseLocalMaterial(resource);
    void runDiskCleanup().catch(error => baiduNetdiskLogger("storage").warn("任务完成后的素材盘检查失败", { error }));
  }
  if (!isBaiduNetdiskPlayletCleanupEnabled()) return;
  if (!resource || typeof resource !== "object") return;
  const candidate = resource as { id?: unknown; shareText?: unknown; resourceName?: unknown };
  const id = typeof candidate.id === "string"
    || typeof candidate.id === "number"
    || typeof candidate.id === "bigint"
    ? String(candidate.id)
    : typeof candidate.shareText === "string" && typeof candidate.resourceName === "string"
      ? createRecordId(shareKeyFromText(candidate.shareText), candidate.resourceName)
      : "";
  if (!id) return;
  const record = getDownloadRecordsRepository().findById(id);
  if (
    !record
    || record.state !== "completed"
    || !record.remoteResourcePath
    || !record.remoteResourceFsId
    || record.remoteResourceCleanupCompletedAt
  ) {
    return;
  }

  const cleanupLogger = baiduNetdiskLogger("storage", {
    resourceName: record.resourceName,
    remoteResourcePath: record.remoteResourcePath,
  });
  try {
    const config = readConfig();
    await startCdp(false);
    const runtime = await importBaiduNetdiskDownloadRuntimePackage();
    await runBaiduCdpOperationExclusive(`清理网盘剧目目录：${record.resourceName}`, () =>
      runtime.deleteBaiduNetdiskPlayletDirectory({
        port: cdpPort(config),
        shareText: record.shareText,
        path: record.remoteResourcePath!,
        fsId: record.remoteResourceFsId!,
      }),
    );
    upsertDownloadRecord({
      ...record,
      remoteResourceCleanupCompletedAt: new Date().toISOString(),
      remoteResourceCleanupError: undefined,
    });
    cleanupLogger.info("Remote playlet directory cleanup completed after task success");
  } catch (error) {
    const cleanupError = readableError(error);
    upsertDownloadRecord({
      ...record,
      remoteResourceCleanupError: cleanupError,
    });
    cleanupLogger.warn("Remote playlet directory cleanup failed after task success", {
      error: cleanupError,
    });
    throw Object.assign(
      new Error(`任务已成功，但自动清理百度网盘剧目目录失败：${cleanupError}`),
      { cause: error },
    );
  }
}

function isRemoteMaterialValidationError(
  error: unknown,
  material: "episode" | "ownership-images" | "ownership-files" | "poster" | "ai-production-proof",
) {
  return Boolean(
    error
    && typeof error === "object"
    && "_tag" in error
    && error._tag === "RemoteMaterialValidationError"
    && "material" in error
    && error.material === material,
  );
}

function readableError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const normalizedMessage = message.replace(/^(Error:\s*)+/g, "");
  const transferJsonMatch = normalizedMessage.match(/保存分享到网盘失败：(\{.*\})/);
  const ownListJsonMatch = normalizedMessage.match(/读取我的网盘目录失败：([^；]+)；(?:.*?；)?(\{.*\})/);

  if (transferJsonMatch) {
    try {
      const data = JSON.parse(transferJsonMatch[1]) as {
        errno?: number;
        errmsg?: string;
        show_msg?: string;
        message?: string;
        request_id?: string | number;
      };
      const apiMessage = data.show_msg || data.errmsg || data.message || "";

      if (
        data.errno === -6 ||
        apiMessage.includes("账户已过期") ||
        apiMessage.includes("重新登陆")
      ) {
        return "百度网盘账号登录已过期，请在百度网盘客户端重新登录后再下载";
      }

      return `保存分享到网盘失败：${apiMessage || "百度接口返回异常"}；errno=${data.errno ?? "-"}${
        data.request_id ? `；request_id=${data.request_id}` : ""
      }`;
    } catch {
      return normalizedMessage;
    }
  }

  if (ownListJsonMatch) {
    try {
      const dir = ownListJsonMatch[1];
      const data = JSON.parse(ownListJsonMatch[2]) as {
        errno?: number;
        errmsg?: string;
        show_msg?: string;
        message?: string;
        request_id?: string | number;
      };
      const apiMessage = data.show_msg || data.errmsg || data.message || "";
      if (data.errno === -6 || apiMessage.includes("账户已过期") || apiMessage.includes("重新登陆")) {
        return "百度网盘账号登录已过期，请在百度网盘客户端重新登录后再下载";
      }
      if (data.errno === 1 || data.errno === 4) {
        return `读取我的网盘目录失败：${dir}；百度接口临时异常或登录态不可用，请确认客户端已登录并重启为 CDP 模式后重试；errno=${data.errno}${
          data.request_id ? `；request_id=${data.request_id}` : ""
        }`;
      }
      return `读取我的网盘目录失败：${dir}；${apiMessage || "百度接口返回异常"}；errno=${data.errno ?? "-"}${
        data.request_id ? `；request_id=${data.request_id}` : ""
      }`;
    } catch {
      return normalizedMessage;
    }
  }

  if (normalizedMessage.includes("账户已过期") || normalizedMessage.includes("重新登陆")) {
    return "百度网盘账号登录已过期，请在百度网盘客户端重新登录后再下载";
  }

  return normalizedMessage;
}

function downloadRecordsResult(): BaiduNetdiskDownloadRecordResult {
  const repository = getDownloadRecordsRepository();
  return {
    path: repository.databasePath,
    records: repository.list(),
  };
}

function clearDownloadRecords(): BaiduNetdiskDownloadRecordResult {
  getDownloadRecordsRepository().clear();
  broadcastDownloadRecordsChanged();
  return downloadRecordsResult();
}

function broadcastDownloadRecordsChanged() {
  const result = downloadRecordsResult();
  emitIpcEvent("baidu-netdisk:downloads:changed", result);
}

export function registerBaiduNetdiskPlatformHandlers() {
  startDiskCleanupMonitor();
  const cleanupStore = createValidatedStore<AutoCleanupJournal>({ name: "baidu-netdisk-auto-cleanup", defaults: { pending: null, pausedReason: "" } });
  const autoCleanup = new BaiduAutoCleanup({
    enabled: isBaiduNetdiskAutoCleanupEnabled,
    ready: async () => (await status()).ready,
    occupied: () => queuedBaiduCdpOperations > 0 || activeDownloadOperations.size > 0,
    port: () => cdpPort(readConfig()),
    runtime: () => import("@dramabridge/baidu-netdisk-automation"),
    exclusive: action => runBaiduCdpOperationExclusive("网盘容量自动清理", action),
    protectedPaths: () => getDownloadRecordsRepository().list().filter(record => record.state === "pending" || record.state === "downloading").flatMap(record => [record.remoteResourcePath, record.remoteTransferPath].filter((path): path is string => !!path)),
    journal: () => ({ pending: cleanupStore.get("pending"), pausedReason: cleanupStore.get("pausedReason"), sweepActive: cleanupStore.get("sweepActive") }),
    saveJournal: value => cleanupStore.set(value),
    warn: message => baiduNetdiskLogger("storage").warn("自动清理已暂停", { message }),
  });
  autoCleanup.start();
  app.on("before-quit", () => autoCleanup.stop());
  ipcMain.handle("baidu-netdisk:auto-cleanup:status", () => autoCleanup.getStatus());
  ipcMain.handle("baidu-netdisk:auto-cleanup:resume", () => { autoCleanup.resume(); return autoCleanup.getStatus(); });
  type QuotaSnapshot = { used: number; total: number; checkedAt: string };
  let quotaCache: QuotaSnapshot | null = null;
  let nextQuotaCheck = 0;
  let quotaPending: Promise<QuotaSnapshot | null> | undefined;
  ipcMain.handle("baidu-netdisk:quota:get", async () => {
    if (quotaPending) return quotaPending;
    const recent = autoCleanup.getStatus();
    if (recent.used !== undefined && recent.total && recent.checkedAt && Date.now() - Date.parse(recent.checkedAt) < 60_000) {
      quotaCache = { used: recent.used, total: recent.total, checkedAt: recent.checkedAt };
      return quotaCache;
    }
    if (Date.now() < nextQuotaCheck || queuedBaiduCdpOperations > 0 || activeDownloadOperations.size > 0) return quotaCache;
    nextQuotaCheck = Date.now() + 60_000;
    quotaPending = (async () => {
      try {
        if (!(await status()).ready) { quotaCache = null; return null; }
        const runtime = await import("@dramabridge/baidu-netdisk-automation");
        const result = await runBaiduCdpOperationExclusive("读取网盘容量", () => runtime.readBaiduCleanup(cdpPort(readConfig()), "quota"));
        quotaCache = result.quota ? { ...result.quota, checkedAt: new Date().toISOString() } : null;
        return quotaCache;
      } catch { quotaCache = null; return null; }
      finally { quotaPending = undefined; }
    })();
    return quotaPending;
  });
  ipcMain.handle(
    "baidu-netdisk:config:get",
    (): BaiduNetdiskConfigResult => ({
      config: readConfig(),
      path: configPath(),
    }),
  );

  ipcMain.handle("baidu-netdisk:config:select-executable", async (event) => {
    const currentConfig = readConfig();
    const currentPath = currentConfig.executablePath.replace(
      /[\\/]module[\\/]BrowserEngine[\\/]BaiduNetdiskUnite\.exe$/i,
      "",
    ).replace(process.platform === "darwin" ? /\/Contents\/MacOS\/BaiduNetdisk$/ : /$^/, "");
    const selectedPath = await selectDirectory(event, {
      title: process.platform === "darwin" ? "选择百度网盘应用（BaiduNetdisk.app）" : "选择百度网盘安装目录（BaiduNetdisk 文件夹）",
      defaultPath: currentPath
        ? /\.exe$/i.test(currentPath) ? path.dirname(currentPath) : currentPath
        : process.platform === "darwin" ? "/Applications" : undefined,
      properties: process.platform === "darwin" ? ["openFile", "openDirectory"] : ["openDirectory"],
    });

    if (!selectedPath) return null;
    const runtime = await importBaiduNetdiskRuntimePackage();
    await runtime.findBaiduNetdiskExecutable(selectedPath);
    const config = normalizeConfig({
      ...currentConfig,
      executablePath: selectedPath,
    });
    writeConfig(config);
    return { config, path: configPath() } satisfies BaiduNetdiskConfigResult;
  });

  ipcMain.handle("baidu-netdisk:config:save", async (_event, config: Partial<BaiduNetdiskConfig>) => {
    const nextConfig = normalizeConfig({
      ...readConfig(),
      ...config,
    });

    if (config.executablePath !== undefined && nextConfig.executablePath) {
      const runtime = await importBaiduNetdiskRuntimePackage();
      await runtime.findBaiduNetdiskExecutable(nextConfig.executablePath);
    }
    writeConfig(nextConfig);

    return {
      config: nextConfig,
      path: configPath(),
    } satisfies BaiduNetdiskConfigResult;
  });

  ipcMain.handle("baidu-netdisk:service:status", () => status());
  ipcMain.handle("baidu-netdisk:service:start-cdp", () => startCdp(false));
  ipcMain.handle("baidu-netdisk:service:restart-cdp", () => startCdp(true));
  ipcMain.handle("baidu-netdisk:downloads:list", () => downloadRecordsResult());
  ipcMain.handle("baidu-netdisk:downloads:clear", () => clearDownloadRecords());
  ipcMain.handle("baidu-netdisk:downloads:control", (_event, request: { targetName: string; action: "pause" | "resume" | "delete" }) =>
    controlDownloadTask(request.targetName, request.action),
  );
  ipcMain.handle("baidu-netdisk:share:download", (_event, request) =>
    downloadShare(request as BaiduNetdiskShareDownloadRequest | undefined),
  );
  ipcMain.handle("baidu-netdisk:share:ensure-downloaded", (_event, request) =>
    ensureBaiduNetdiskShareDownloaded(
      withAppVideoTranscode(request as BaiduNetdiskEnsureDownloadedRequest),
    ),
  );

  setTimeout(() => {
    void recoverPendingRemoteTransferCleanups();
  }, 1_000);
}

export async function transferTiktokDramaNetdiskVideos(options: { title: string; shareText: string; episodeCount: number; onProgress?: (progress: { completed: number; total: number; stage: string }) => void }) {
  const { transferBaiduDramaVideos } = await import("@dramabridge/baidu-netdisk-automation");
  return runBaiduCdpOperationExclusive("转存 TikTok 剧目视频", () => transferBaiduDramaVideos({
    ...options, parentDirectoryName: "TikTok短剧", port: cdpPort(readConfig()),
  }));
}

export async function transferWechatRecreationVideos(options: { title: string; shareText: string; episodeCount: number; onProgress?: (progress: { completed: number; total: number; stage: string }) => void }) {
 const { transferBaiduDramaVideos } = await import("@dramabridge/baidu-netdisk-automation");
 return runBaiduCdpOperationExclusive("视频号二创转存", () => transferBaiduDramaVideos({ ...options, recreation: true, parentDirectoryName: "微信视频号60%素材汇总", port: cdpPort(readConfig()) }));
}

export async function transferKuaishouRecreationVideos(options: { prepareBundle?: boolean; bundleCovers?: { directory: string; files: { server_filename: string; path: string; size: number; md5?: string; fs_id?: string | number }[] }; title: string; versionTitle: string; shareText: string; episodeCount: number; onProgress?: (progress: { completed: number; total: number; stage: string }) => void }) {
 const { transferBaiduDramaVideos } = await import("@dramabridge/baidu-netdisk-automation");
 return runBaiduCdpOperationExclusive("快手二创云端转存", () => transferBaiduDramaVideos({ ...options, recreation: true, parentDirectoryName: "快手_二创集合", port: cdpPort(readConfig()) }));
}
