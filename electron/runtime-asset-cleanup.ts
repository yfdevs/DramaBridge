import { runPaths } from "@dramabridge/file-utils";
import { cleanupStaleRuntimeArtifacts } from "@dramabridge/media-assets";
import path from "node:path";
import { app } from "electron";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { logMain } from "./main-logger";
import { resolveGlobalPlatformDirectories } from "./global-app-config";
import { cleanupRunCache } from "./core/run-cache-cleanup";
import { readStorageDiskStatus } from "./core/storage-disk";

type RuntimeAssetCleanupRoot = {
  platform: string;
  rootPath: string;
  maxDepth: number;
  retentionMs: number;
};

export type RuntimeAssetCleanupRunOptions = {
  reason: "startup" | "scheduled" | "disk-pressure" | "manual";
  diskPressure?: boolean;
  dryRun?: boolean;
};

const cleanupRoots = new Map<string, RuntimeAssetCleanupRoot>();
const scheduledCleanupIntervalMs = 60 * 60 * 1000;
const diskPressureMinimumAgeMs = 2 * 60 * 60 * 1000;
let scheduledCleanupTimer: NodeJS.Timeout | null = null;
let cleanupOperation: Promise<void> | null = null;

async function cleanupDisposableRunCaches(options: RuntimeAssetCleanupRunOptions) {
  // If process discovery fails, leave caches alone rather than delete a running runtime.
  const execute = promisify(execFile);
  const processSnapshot = process.platform === "win32"
    ? await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process | Select-Object ExecutablePath,CommandLine | ConvertTo-Json -Compress"],
    { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })
    : await execute("ps", ["-ax", "-o", "command="], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
  const processes = process.platform === "win32"
    ? JSON.parse(processSnapshot.stdout) as { ExecutablePath?: string; CommandLine?: string }[]
    : [];
  const activePaths = processes.flatMap(item => item.ExecutablePath ? [item.ExecutablePath] : []);
  const activeCommands = process.platform === "win32"
    ? processes.flatMap(item => item.CommandLine ? [item.CommandLine] : [])
    : processSnapshot.stdout.split("\n");
  const runRoot = path.dirname(resolveGlobalPlatformDirectories("baidu-netdisk", {
    runDataDir: path.join(app.getPath("userData"), ".drama-runs", "baidu-netdisk"),
    localMaterialRoot: "",
  }).runDataDir);
  const roots = [
    { root: path.join(runPaths(path.join(runRoot, "baidu-netdisk")).cacheDir, "cdp-launchers"), kind: "launchers" as const },
    { root: path.join(runRoot, "baidu-netdisk", "cdp-launchers"), kind: "launchers" as const },
    { root: path.join(app.getPath("userData"), "baidu-netdisk", "cdp-launchers"), kind: "launchers" as const },
    { root: path.join(runRoot, "diagnostics"), kind: "diagnostics" as const },
  ];
  for (const cache of roots) {
    const disk = await readStorageDiskStatus(cache.root);
    const result = await cleanupRunCache({ ...cache, activePaths, activeCommands,
      diskPressure: options.diskPressure || options.reason === "manual" || (disk?.usedPercent ?? 0) >= 80,
      dryRun: options.dryRun });
    if (result.planned.length || result.failures.length) {
      logMain(result.failures.length ? "warn" : "info", "运行缓存清理完成", {
        ...result, cleanupReason: options.reason, dryRun: Boolean(options.dryRun),
      }, "storage");
    }
  }
}

export function registerRuntimeAssetCleanupRoot(root: RuntimeAssetCleanupRoot) {
  cleanupRoots.set(root.platform, {
    ...root,
    rootPath: path.resolve(root.rootPath),
    maxDepth: Math.max(1, root.maxDepth),
    retentionMs: Math.max(diskPressureMinimumAgeMs, root.retentionMs),
  });
}

export function runRuntimeAssetCleanup(options: RuntimeAssetCleanupRunOptions) {
  if (cleanupOperation) return cleanupOperation;

  cleanupOperation = (async () => {
    try {
      await cleanupDisposableRunCaches(options);
    } catch (error) {
      logMain("warn", "运行缓存清理失败，本次保留缓存", { error, reason: options.reason }, "storage");
    }
    for (const root of cleanupRoots.values()) {
      try {
        const result = await cleanupStaleRuntimeArtifacts({
          rootPath: root.rootPath,
          maxDepth: root.maxDepth,
          minimumAgeMs: options.diskPressure
            ? diskPressureMinimumAgeMs
            : root.retentionMs,
          dryRun: options.dryRun,
        });

        if (result.deletedDirectoryCount > 0 || result.failures.length > 0) {
          logMain(
            result.failures.length > 0 ? "warn" : "info",
            options.dryRun
              ? "Runtime asset cleanup preview completed"
              : "Runtime asset cleanup completed",
            {
              platform: root.platform,
              reason: options.reason,
              rootPath: result.rootPath,
              candidates: result.candidateCount,
              active: result.activeCount,
              young: result.youngCount,
              deleted: result.deletedDirectoryCount,
              reclaimedLogicalBytes: result.reclaimedLogicalBytes,
              failures: result.failures,
            },
            "storage",
          );
        }
      } catch (error) {
        logMain(
          "warn",
          "Runtime asset cleanup failed",
          { platform: root.platform, reason: options.reason, rootPath: root.rootPath, error },
          "storage",
        );
      }
    }
  })().finally(() => {
    cleanupOperation = null;
  });

  return cleanupOperation;
}

export function startRuntimeAssetCleanupMonitor() {
  if (scheduledCleanupTimer) return;
  void runRuntimeAssetCleanup({ reason: "startup" });
  scheduledCleanupTimer = setInterval(() => {
    void runRuntimeAssetCleanup({ reason: "scheduled" });
  }, scheduledCleanupIntervalMs);
  scheduledCleanupTimer.unref();
}
