import { runPaths, safeFileName } from "@dramabridge/file-utils";
import { app } from "electron";
import { waitForDownload } from "./download-wait";
import { emitIpcEvent, trpcIpc as ipcMain } from "../../ipc";
import Store from "electron-store";
import { createValidatedStore } from "../../core/config-store";
import { createAsyncCache } from "../../core/async-cache";
import {
  attachLocalMaterialRelease,
  releaseLocalMaterial,
  ensureAiPoster,
  listLocalEpisodeFiles,
  selectBaiduEpisodePathsWithAi,
  VideoTranscodeQueue,
} from "@dramabridge/media-assets";
import { ensureBaiduNetdiskEpisodeVideos, type EnsureBaiduNetdiskEpisodeVideosOptions } from "@dramabridge/media-assets/baidu-netdisk";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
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
  resolveGlobalPlatformDirectories,
} from "../../global-app-config";
import { playwrightBrowsersPath, resolveFromAppRoot, selectDirectory } from "../shared";
import { createElectronPlatformLogger } from "../../platform-logger";
import { runRuntimeAssetCleanup } from "../../runtime-asset-cleanup";
import { MaterialDiskCleanup, baiduDownloadFailureReason } from "../../core/material-disk-cleanup";
import { readStorageDiskStatus } from "../../core/storage-disk";
import { captureMaterialFileIdentities, matchMaterialFileIdentities, preserveOriginalMaterialTimes, type MaterialFileIdentity } from "../../core/material-file-identities";
import { BAIDU_NETDISK_EXTERNAL_DIRECTORY } from "./material-location";
import { resetLocalResourceForRedownload } from "./redownload";
import { youtubeMaterialProtection } from "../youtube-drama/material-protection";

export type BaiduNetdiskConfig = {
  debugPort: string;
  executablePath: string;
};

type BaiduNetdiskStore = {
  config: Partial<BaiduNetdiskConfig> & Record<string, string | undefined>;
  lastDetectedPath: string;
};

type BaiduNetdiskCdpStatus = {
  platform: "baidu-netdisk";
  isWindows: boolean;
  supported: boolean;
  os: string;
  port: number;
  appRunning: boolean;
  cdpRunning: boolean;
  probeIssue?: "refused" | "identity" | "targets" | "component";
  probeDetail?: string;
  rechecking?: boolean;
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
  reusedEpisodeIndexes?: number[];
  episodeTaskNames?: string[];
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
  discoverProofs?: "ownership" | "production";
  requireAllDiscoveredAssets?: boolean;
  requiredOwnership?: {
    minimumImages?: number;
  };
  requiredOwnershipFiles?: number;
  requiredPosterImages?: number;
  posterFallback?: {
    title?: string;
    summary?: string;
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

export function baiduNetdiskLogDir() {
  return runPaths(baiduNetdiskRunDataDir()).logDir;
}

function baiduNetdiskLogFilePath() {
  return runPaths(baiduNetdiskRunDataDir()).logFilePath;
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
  controller: AbortController;
  waiters: number;
  requestKey: string;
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
  openProtection: () => {
    const recent = getDownloadRecordsRepository().protectedMaterialPaths(
      new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    );
    const { runDataDir } = resolveGlobalPlatformDirectories("youtube-drama", {
      runDataDir: path.join(app.getPath("userData"), ".drama-runs", "youtube-drama"),
      localMaterialRoot: "",
    });
    const queue = youtubeMaterialProtection(runDataDir, getGlobalMaterialDirectory());
    return {
      *paths() { yield* recent; yield* queue.paths(); },
      close: () => queue.close(),
    };
  },
  beforeDelete: async directory => {
    const files = await captureMaterialFileIdentities(directory);
    const journal = getMaterialIdentityStore();
    const previous = journal.get("directories");
    journal.set("directories", { ...previous, [normalizedPathKey(directory)]: preserveOriginalMaterialTimes(files, previous[normalizedPathKey(directory)] ?? []) });
  },
  // This top-level directory contains multiple unpublished dramas, not one disposable download.
  protectedPaths: () => [path.join(getGlobalMaterialDirectory(), "wechat-video"), ...pendingDownloadPaths, ...sessionMaterialPaths.keys(),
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

async function runBaiduOperation<T>(label: string, operation: () => Promise<T>): Promise<T> {
  baiduNetdiskLogger("netdisk").info("Netdisk operation started", { action: label });
  try {
    if (Date.now() < baiduRiskBlockedUntil) {
      throw new Error("[BAIDU_NETDISK_RISK_CONTROL] 百度网盘自动操作暂停中，请在客户端完成验证后稍后手动重试");
    }
    return await operation();
  } catch (error) {
    if (String(error).includes("BAIDU_NETDISK_RISK_CONTROL")) {
      // Rejected operations must not extend the existing cooldown.
      if (Date.now() >= baiduRiskBlockedUntil) baiduRiskBlockedUntil = Date.now() + 60_000;
      baiduNetdiskLogger("netdisk").warn("Baidu risk control paused automatic operations", {
        action: label, blockedUntil: new Date(baiduRiskBlockedUntil).toISOString(),
      });
    }
    throw error;
  } finally {
    baiduNetdiskLogger("netdisk").info("Netdisk operation finished", { action: label });
  }
}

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
    .then(() => runBaiduOperation(label, operation))
    .finally(() => { queuedBaiduCdpOperations = Math.max(0, queuedBaiduCdpOperations - 1); });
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
        lastDetectedPath: "",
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
  if (config.executablePath !== readConfig().executablePath) {
    pendingDiscovery?.abort(new Error("安装目录已更改，已停止本次查找"));
  }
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
    discoverProofs: request.discoverProofs,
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
    runPaths(resolveFromAppRoot(settings.runDataDir)).cacheDir,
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
      lastDetectedPath?: string;
    }) => Promise<BaiduNetdiskCdpStatus>;
    startBaiduNetdiskCdp: (options: {
      port: number;
      executablePath?: string;
      lastDetectedPath?: string;
      discoverySignal?: AbortSignal;
      restart?: boolean;
      automatic?: boolean;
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
      localArchiveTimeoutMs?: number;
      onArchiveProgress?: (nativeStatus: string, transferredBytes: number, totalBytes: number) => void;
      shareText: string;
      resourceName?: string;
      expectedEpisodeCount?: number;
      episodeDownloadLimit?: number;
      episodeDownloadNumbers?: number[];
      localEpisodeIndexes?: number[];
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
      discoverProofs?: "ownership" | "production";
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
    }) => Promise<Omit<BaiduNetdiskShareDownloadResult, "downloadDir"> & {
      finishLocalArchive?: () => Promise<Omit<BaiduNetdiskShareDownloadResult, "downloadDir">>;
    }>;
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
      assertCurrent?: () => void;
      commandTimeoutMs?: number;
    }) => Promise<boolean>;
  };
  runtime.configureBaiduNetdiskAutomationLogging({
    logFilePath: baiduNetdiskLogFilePath(),
    retentionDays: 3,
  });
  return runtime;
}

function clientOptions(config: BaiduNetdiskConfig) {
  return {
    port: cdpPort(config),
    executablePath: config.executablePath || undefined,
    lastDetectedPath: getStore().get("lastDetectedPath"),
  };
}

let cachedStatus: { key: string; read: () => Promise<BaiduNetdiskCdpStatus> } | undefined;
async function status() {
  const config = readConfig();
  const key = JSON.stringify([config.debugPort, config.executablePath]);
  if (!cachedStatus || cachedStatus.key !== key) {
    let lastReady = false;
    let misses = 0;
    let firstMiss = 0;
    let previous = "";
    cachedStatus = { key, read: createAsyncCache(async () => {
      const { checkBaiduNetdiskCdpStatus } = await importBaiduNetdiskRuntimePackage();
      const started = Date.now();
      const result = await checkBaiduNetdiskCdpStatus(clientOptions(config));
      const elapsedMs = Date.now() - started;
      if (result.ready) {
        lastReady = true;
        misses = 0;
      } else if (++misses === 1) {
        firstMiss = started;
      }
      const outageMs = misses ? Date.now() - firstMiss : 0;
      const rechecking = result.supported && !result.ready &&
        (lastReady || result.cdpRunning || result.probeIssue === "identity") &&
        (misses < 3 || outageMs < 5_000);
      const state = result.ready ? "ready" : String(result.probeIssue) + (rechecking ? "-retry" : "-failed");
      if (state !== previous && (previous || result.probeIssue !== "refused")) {
        const details = { port: result.port, stage: result.probeIssue, elapsedMs, misses, outageMs,
          rechecking, appRunning: result.appRunning, cdpRunning: result.cdpRunning, targetCount: result.targetCount,
          reason: result.probeDetail?.slice(0, 300) };
        if (result.ready) baiduNetdiskLogger("netdisk").info("百度网盘连接就绪", details);
        else baiduNetdiskLogger("netdisk").warn("百度网盘连接检查未通过", details);
      }
      previous = state;
      return rechecking
        ? { ...result, rechecking, message: "网盘暂时没有响应，正在自动复查。已有下载可能仍在进行，请稍候。" }
        : result;
    }, 2_000) };
  }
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
let pendingDiscovery: AbortController | undefined;

function startCdp(restart: boolean, automatic = false) {
  // Startup, the connection dialog and external API share the same client.
  // Overlapping launches can otherwise terminate each other's new process.
  if (pendingCdpStart) return pendingCdpStart;
  pendingDiscovery = new AbortController();
  pendingCdpStart = startCdpOnce(restart, pendingDiscovery.signal, automatic).finally(() => {
    pendingCdpStart = undefined;
    pendingDiscovery = undefined;
    cachedStatus = undefined;
  });
  return pendingCdpStart;
}

async function startCdpOnce(restart: boolean, discoverySignal: AbortSignal, automatic: boolean) {
  const config = readConfig();
  const { startBaiduNetdiskCdp } = await importBaiduNetdiskRuntimePackage();

  cachedStatus = undefined;
  const options = clientOptions(config);
  const result = await startBaiduNetdiskCdp({
    ...options,
    discoverySignal,
    restart,
    automatic,
    // Keep the Mac client profile stable across task/run-data directory changes.
    launcherCacheDir: process.platform === "darwin" ? undefined : path.join(runPaths(baiduNetdiskRunDataDir()).cacheDir, "cdp-launchers"),
  });
  // This is a hint for the next launch, never a manual override.
  if (!config.executablePath && result.executablePath && options.lastDetectedPath !== result.executablePath) {
    try {
      getStore().set("lastDetectedPath", result.executablePath);
    } catch (error) {
      baiduNetdiskLogger("netdisk").warn("百度网盘已连接，未能记住安装位置", { error });
    }
  }
  return result;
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

  // A busy renderer can miss a component probe while its downloads continue.
  // Never terminate a client whose automation endpoint is already reachable.
  if (currentStatus.probeIssue !== "refused" || currentStatus.rechecking) {
    return { action: "recheck" as const, status: currentStatus };
  }
  const launchResult = await startCdp(currentStatus.appRunning, true);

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
  const normalizedRequest = normalizeEnsureDownloadRequest(request);
  normalizedRequest.signal?.throwIfAborted();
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

  // Requests sharing a record can have different target roots and upload requirements.
  const requestKey = JSON.stringify({ ...normalizedRequest, signal: undefined, onStableEpisodeFiles: undefined });
  if (activeOperation && (activeOperation.requestKey !== requestKey || activeOperation.controller.signal.aborted)) {
    await waitForDownload(activeOperation.promise.catch(() => undefined), normalizedRequest.signal);
    normalizedRequest.signal?.throwIfAborted();
    return ensureBaiduNetdiskShareDownloaded(request);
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
  const subscribe = async (operation: ActiveDownloadOperation) => {
    const listener = normalizedRequest.onStableEpisodeFiles;
    const notify: StableEpisodeFilesListener = files => listener?.(files);
    if (listener) operation.stableEpisodeFilesListeners.add(notify);
    operation.waiters++;
    try {
      return protectResult(await waitForDownload(operation.promise, normalizedRequest.signal));
    } catch (error) {
      releaseSessionMaterial(localPath);
      throw error;
    } finally {
      operation.stableEpisodeFilesListeners.delete(notify);
      operation.waiters--;
      if (!operation.waiters && normalizedRequest.signal?.aborted) {
        operation.controller.abort(normalizedRequest.signal.reason);
      }
    }
  };
  if (activeOperation) return subscribe(activeOperation);

  const stableEpisodeFilesListeners = new Set<StableEpisodeFilesListener>();
  const controller = new AbortController();
  const requestWithListenerBroadcast: BaiduNetdiskEnsureDownloadedRequest = {
    ...normalizedRequest,
    signal: controller.signal,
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
  const promise = (async () => {
    pendingDownloadPaths.add(materialKey);
    try {
      await runDiskCleanup([localPath]);
    } finally {
      pendingDownloadPaths.delete(materialKey);
    }
    controller.signal.throwIfAborted();
    return ensureBaiduNetdiskShareDownloadedOnce(id, shareKey, requestWithListenerBroadcast);
  })().finally(() => {
    activeDownloadOperations.delete(id);
  });
  const operation = { controller, waiters: 0, promise, stableEpisodeFilesListeners, localPath, requestKey };
  activeDownloadOperations.set(id, operation);
  return subscribe(operation);
}

function ensureDownloadRecordId(request: BaiduNetdiskEnsureDownloadedRequest) {
  let name = request.episodeDownloadLimit ? `${request.resourceName}\nlimit=${request.episodeDownloadLimit}` : request.resourceName;
  if (request.episodeDownloadNumbers) name += `\nepisodes=${[...request.episodeDownloadNumbers].sort((a, b) => a - b).join(",")}`;
  if (request.requesterPlatform === "external-api") name = `external-api\n${name}`;
  if (request.requesterPlatform === "wechat-drama" && path.basename(request.localEpisodeVideoRoot) === "wechat-video")
    name = `wechat-video\n${name}`;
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

export async function controlExternalBaiduNetdiskDownload(
  request: { shareText: string; resourceName: string },
  action: "pause" | "resume",
  requesterPlatform = "external-api",
  assertCurrent?: () => void,
) {
  const record = getExternalBaiduNetdiskDownloadRecord(request, requesterPlatform);
  if (!record) throw new Error("下载尚未开始，暂时无法控制");
  assertDisposableBaiduDownloadDir(record.downloadDir);
  const runtime = await importBaiduNetdiskDownloadRuntimePackage();
  // The desktop bridge has a 35s reply deadline. The native queue already
  // serializes its controls and status reads, independently of cloud transfers.
  const desktop = requesterPlatform === "youtube-drama";
  const runControl = desktop ? runBaiduOperation : runBaiduCdpOperationExclusive;
  return runControl(`external-api:${action}`, () => runtime.controlBaiduNetdiskDownloadTask({
    port: cdpPort(), targetName: record.resourceName, action, expectedDownloadRoot: record.downloadDir,
    matchAllInDownloadRoot: true, assertCurrent, commandTimeoutMs: desktop ? 8_000 : undefined,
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
    remoteResourcePath: existingRecord?.remoteResourcePath,
    remoteResourceFsId: existingRecord?.remoteResourceFsId,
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

  let downloadStateUnconfirmed = false;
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
    let preparingFallbackPoster = false;
    const runDownload = (overrides: Partial<EnsureBaiduNetdiskEpisodeVideosOptions> = {}) => ensureBaiduNetdiskEpisodeVideos({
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
      discoverProofs: request.discoverProofs,
      requireAllDiscoveredAssets: request.requireAllDiscoveredAssets,
      requiredOwnership: request.requiredOwnership,
      requiredOwnershipFiles: request.requiredOwnershipFiles,
      requiredPosterImages: request.requiredPosterImages,
      requiredAiProductionProofFiles: request.requiredAiProductionProofFiles,
      requiredMetadataTextFiles: request.requiredMetadataTextFiles,
      mergeOwnershipMaterials: request.mergeOwnershipMaterials,
      timeoutMs,
      noProgressTimeoutMs: request.requesterPlatform === "youtube-drama" ? 300_000 : undefined,
      pollIntervalMs: request.pollIntervalMs,
      downloadDir: uniqueDownloadDir,
      sourceLocalPath: request.forceRedownload ? undefined : existingRecord?.localPath,
      downloadTaskName: existingRecord?.resourceName,
      downloadShare: async (downloadRequest) => {
        await ensureDownloadDiskSpace([uniqueDownloadDir, request.localEpisodeVideoRoot]);
        const downloadResult = await runBaiduCdpOperationExclusive(downloadRequest.resourceName, () =>
          downloadBaiduNetdiskShare({
            shareText: downloadRequest.shareText,
            onArchiveProgress(nativeStatus, transferredBytes, totalBytes) {
              record = upsertDownloadRecord({
                ...record, nativeStatus, transferredBytes, totalBytes, state: "downloading",
                progressPercent: Math.floor(transferredBytes * 100 / totalBytes),
              });
            },
            localArchiveTimeoutMs: request.requesterPlatform === "youtube-drama" ? timeoutMs : undefined,
            resourceName: downloadRequest.resourceName,
            expectedEpisodeCount: downloadRequest.expectedEpisodeCount,
            episodeDownloadLimit: downloadRequest.episodeDownloadLimit,
            episodeDownloadNumbers: downloadRequest.episodeDownloadNumbers,
            inferEpisodeCount: downloadRequest.inferEpisodeCount,
            localEpisodeIndexes: downloadRequest.localEpisodeIndexes,
            expectedOwnershipCounts: downloadRequest.expectedOwnershipCounts,
            expectedOwnershipFiles: downloadRequest.expectedOwnershipFiles,
            expectedPosterImages: downloadRequest.expectedPosterImages,
            expectedAiProductionProofFiles: downloadRequest.expectedAiProductionProofFiles,
            expectedMetadataTextFiles: downloadRequest.expectedMetadataTextFiles,
            downloadEpisodeVideos: downloadRequest.downloadEpisodeVideos,
            downloadAssetMaterials: downloadRequest.downloadAssetMaterials,
            discoverProofs: downloadRequest.discoverProofs,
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
        if (downloadResult.finishLocalArchive) return downloadResult.finishLocalArchive();
        if (downloadResult.remoteResourceRoot) {
          record = upsertDownloadRecord({
            ...record,
            remoteResourcePath: downloadResult.remoteResourceRoot.path,
            remoteResourceFsId: String(downloadResult.remoteResourceRoot.fsId),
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
          nativeStatus: progress.phase === "scan" ? "正在核对分享并等待提交网盘下载"
            : progress.phase === "download-submitted" ? "已提交下载请求，等待网盘客户端确认"
            : progress.nativeStatus ?? record.nativeStatus,
          progressPercent: progress.progressPercent ?? record.progressPercent,
          transferredBytes: progress.transferredBytes ?? record.transferredBytes,
          totalBytes: progress.totalBytes ?? record.totalBytes,
          speedText: progress.speedText ?? record.speedText,
          skippedExisting: progress.skippedExisting ?? record.skippedExisting,
          state: !preparingFallbackPoster && (progress.phase === "existing-complete" || progress.phase === "standardized")
            ? "completed"
            : "downloading",
          error: undefined,
        });
      },
      ...overrides,
    });
    let result;
    try {
      result = await runDownload();
    } catch (error) {
      const fallbackEnabled = isAiPosterFallbackEnabled();
      const missingPoster = isRemoteMaterialValidationError(error, "poster");
      if (!fallbackEnabled || !missingPoster) throw error;

      const summary = request.posterFallback?.summary?.trim() ?? "";
      preparingFallbackPoster = true;
      const aiPosterLogger = baiduNetdiskLogger("ai-poster", {
        requesterPlatform: request.requesterPlatform,
        resourceName: request.resourceName,
      });
      aiPosterLogger.warn("Baidu Netdisk did not provide a poster; starting AI generation", {
        summaryLength: summary.length,
      });
      let referenceDir: string | undefined;
      let landscapeReferenceFile: string | undefined;
      try {
        if (error && typeof error === "object" && "landscapeReferenceFile" in error
          && typeof error.landscapeReferenceFile === "string") {
          referenceDir = await mkdtemp(path.join(tmpdir(), "drama-landscape-reference-"));
          const snapshot = path.join(referenceDir, path.basename(error.landscapeReferenceFile));
          try {
            await copyFile(error.landscapeReferenceFile, snapshot);
            landscapeReferenceFile = snapshot;
            aiPosterLogger.info("使用横图作为 AI 竖封面参考", { file: path.basename(snapshot) });
          } catch (copyError) {
            if ((copyError as NodeJS.ErrnoException).code !== "ENOENT") throw copyError;
            aiPosterLogger.warn("横图已移除，改用第一集画面生成封面");
          }
        }
        result = await runDownload({ requiredPosterImages: 0, skipPosterValidation: true });
        try {
          const findFirstEpisode = async (root: string) => (await listLocalEpisodeFiles({
            root, resourceName: request.resourceName,
          })).find(file => file.index === 1 && file.size > 0);
          let firstEpisode = await findFirstEpisode(request.localEpisodeVideoRoot);
          if (!firstEpisode) {
            const referenceRoot = path.join(uniqueDownloadDir, "AI封面参考素材");
            try {
              await runDownload({
                localEpisodeVideoRoot: referenceRoot,
                downloadDir: path.join(referenceRoot, "下载"),
                sourceLocalPath: undefined,
                downloadEpisodeVideos: true, downloadAssetMaterials: false,
                episodeDownloadNumbers: undefined, episodeDownloadLimit: 1,
                inferEpisodeCount: !request.episodeCount, discoverProofs: undefined,
                requiredPosterImages: 0, skipPosterValidation: true, requiredOwnership: {},
                requiredOwnershipFiles: 0, requiredAiProductionProofFiles: 0, requiredMetadataTextFiles: 0,
                onStableEpisodeFiles: undefined, onProgress: undefined,
              });
              firstEpisode = await findFirstEpisode(referenceRoot);
            } catch (downloadError) {
              request.signal?.throwIfAborted();
              if (!landscapeReferenceFile) throw downloadError;
              aiPosterLogger.warn("第一集下载失败，使用横图生成竖封面", { error: readableError(downloadError) });
            }
          }
          if (!firstEpisode && !landscapeReferenceFile) throw new Error("AI 封面生成未找到第一集视频", { cause: error });
          const poster = await ensureAiPoster({
            client: createConfiguredAiClient(),
            model: getConfiguredAiImageModel(),
            retryAttempts: getConfiguredAiCoverGenerationRetryAttempts(),
            localMaterialRoot: request.localEpisodeVideoRoot,
            resourceName: request.resourceName,
            title: request.posterFallback?.title || request.resourceName,
            summary,
            firstEpisodeFile: firstEpisode?.file,
            landscapeReferenceFile,
            signal: request.signal,
            onLog: aiPosterLogger.callback("ai-poster"),
          });
          aiPosterLogger.info("AI poster ready", {
            file: poster.file,
            height: poster.height,
            reused: poster.reused,
            size: poster.size,
            width: poster.width,
          });
        } catch (generationError) {
          request.signal?.throwIfAborted();
          throw Object.assign(
            new Error(`百度网盘未提供海报，AI 兜底生成失败：${readableError(generationError)}`),
            { cause: generationError },
          );
        }
      } finally {
        if (referenceDir) await rm(referenceDir, { recursive: true, force: true });
      }
    }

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
    downloadStateUnconfirmed = message.includes("[download-task-status-unavailable]")
      || message.includes("[NETDISK_NO_PROGRESS]")
      || (request.requesterPlatform === "youtube-drama" && message.includes("[download-task-missing]"));
    upsertDownloadRecord({
      ...record,
      state: "failed",
      error: message,
    });
    throw Object.assign(new Error(message), { cause: error });
  } finally {
    // The caller may retry as soon as this operation settles. Cleanup must
    // finish first, otherwise an old attempt can delete the native download
    // task created by the next attempt for the same resource.
    if (downloadStateUnconfirmed) {
      baiduNetdiskLogger("storage", { resourceName: request.resourceName })
        .warn("客户端状态未确认，保留原下载任务和临时文件供恢复");
    } else await cleanupBaiduNetdiskDownloadArtifacts({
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

export async function cleanupBaiduNetdiskPlayletAfterTaskSuccess(
  resource: unknown,
): Promise<void> {
  if (resource && typeof resource === "object" && "localPath" in resource && typeof resource.localPath === "string") {
    releaseLocalMaterial(resource);
    void runDiskCleanup().catch(error => baiduNetdiskLogger("storage").warn("任务完成后的素材盘检查失败", { error }));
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
  type QuotaSnapshot = { used: number; total: number; checkedAt: string };
  let quotaCache: QuotaSnapshot | null = null;
  let nextQuotaCheck = 0;
  let quotaPending: Promise<QuotaSnapshot | null> | undefined;
  ipcMain.handle("baidu-netdisk:quota:get", async () => {
    if (quotaPending) return quotaPending;
    if (Date.now() < nextQuotaCheck || queuedBaiduCdpOperations > 0 || activeDownloadOperations.size > 0) return quotaCache;
    nextQuotaCheck = Date.now() + 60_000;
    quotaPending = (async () => {
      try {
        if (!(await status()).ready) { quotaCache = null; return null; }
        const runtime = await import("@dramabridge/baidu-netdisk-automation");
        const result = await runBaiduCdpOperationExclusive("读取网盘容量", () => runtime.readBaiduNetdiskQuota(cdpPort(readConfig())));
        quotaCache = { ...result, checkedAt: new Date().toISOString() };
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
}

export async function transferTiktokDramaNetdiskVideos(options: { recreation?: boolean; title: string; shareText: string; episodeCount: number; onProgress?: (progress: { completed: number; total: number; stage: string }) => void }) {
  const { transferBaiduDramaVideos } = await import("@dramabridge/baidu-netdisk-automation");
  return runBaiduCdpOperationExclusive("转存 TikTok 剧目视频", () => transferBaiduDramaVideos({
    ...options, parentDirectoryName: options.recreation ? "TikTok短剧60%素材汇总" : "TikTok短剧", port: cdpPort(readConfig()),
  }));
}

export async function transferWechatRecreationVideos(options: { title: string; shareText: string; episodeCount: number; onProgress?: (progress: { completed: number; total: number; stage: string }) => void }) {
 const { transferBaiduDramaVideos } = await import("@dramabridge/baidu-netdisk-automation");
 return runBaiduCdpOperationExclusive("视频号二创转存", () => transferBaiduDramaVideos({ ...options, recreation: true, batchVideoTransfers: true, parentDirectoryName: "微信视频号60%素材汇总", port: cdpPort(readConfig()) }));
}

export async function transferKuaishouRecreationVideos(options: { prepareBundle?: boolean; bundleCovers?: { directory: string; files: { server_filename: string; path: string; size: number; md5?: string; fs_id?: string | number }[] }; title: string; versionTitle: string; shareText: string; episodeCount: number; onProgress?: (progress: { completed: number; total: number; stage: string }) => void }) {
 const { transferBaiduDramaVideos } = await import("@dramabridge/baidu-netdisk-automation");
 return runBaiduCdpOperationExclusive("快手二创云端转存", () => transferBaiduDramaVideos({ ...options, recreation: true, parentDirectoryName: "快手_二创集合", port: cdpPort(readConfig()) }));
}
