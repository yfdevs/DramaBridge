import { lstat, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { readStorageDiskStatus } from "./storage-disk";

export type MaterialRecord = { resourceName?: string; localPath?: string; localEpisodeVideoRoot?: string; downloadDir?: string; state: string };
const key = (value: string) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
function overlaps(left: string, right: string) {
  const a = key(left), b = key(right);
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

export function canCleanupPlayletDirectory(candidate: string, records: MaterialRecord[], protectedPaths: Iterable<string>, recognizedLegacyDrama = false) {
  for (const protectedPath of protectedPaths) if (overlaps(candidate, protectedPath)) return false;
  for (const record of records) {
    // Native-client download directories are never source-cleanup candidates.
    if (record.downloadDir && overlaps(candidate, record.downloadDir)) return false;
    if (record.state !== "completed" && !(recognizedLegacyDrama && record.state === "failed") && record.localPath && overlaps(candidate, record.localPath)) return false;
  }
  return recognizedLegacyDrama || records.some(record => record.state === "completed" && record.localPath && key(record.localPath) === key(candidate));
}

export type MaterialCleanupResult = {
  dryRun: boolean;
  scannedDirectories: number;
  retainedDirectoryCount: number;
  deleted: string[];
  planned: string[];
  reclaimedBytes: number;
  skipped: Array<{ path: string; reason: string }>;
  failures: string[];
  pressured: string[];
};
export type MaterialCleanupDependencies = {
  roots: () => Iterable<string>;
  protectedPaths: () => Iterable<string>;
  openProtection?: () => { paths(): Iterable<string>; close(): void };
  disk?: typeof readStorageDiskStatus;
  report: (result: MaterialCleanupResult) => void;
  beforeDelete?: (directory: string) => Promise<void>;
};

class ProtectionError extends Error {}

type Candidate = { directory: string; root: string; modified: number; dev: number; ino: number };

// The configured material root is the cleanup boundary. Its direct child folders
// are managed as resources with live and persisted task protection. A caller
// can save lightweight integrity metadata before an idle folder is removed.
export class MaterialDiskCleanup {
  private operation: Promise<MaterialCleanupResult> | undefined;
  constructor(private readonly deps: MaterialCleanupDependencies) {}
  run(options: { dryRun?: boolean } = {}) {
    if (this.operation) return this.operation;
    this.operation = this.sweep(Boolean(options.dryRun)).finally(() => { this.operation = undefined; });
    return this.operation;
  }
  private async sweep(dryRun: boolean) {
    const disk = this.deps.disk ?? readStorageDiskStatus;
    const result: MaterialCleanupResult = { dryRun, scannedDirectories: 0, retainedDirectoryCount: 0, deleted: [], planned: [], reclaimedBytes: 0, skipped: [], failures: [], pressured: [] };
    const volumes = new Map<number, Candidate[]>();
    const seen = new Set<string>();
    for (const value of this.deps.roots()) {
      const root = path.resolve(value);
      if (key(root) === key(path.parse(root).root)) { result.failures.push(`拒绝清理磁盘根目录：${root}`); continue; }
      try {
        if (key(await realpath(root)) !== key(root)) { result.failures.push(`素材根目录包含链接：${root}`); continue; }
        for (const entry of await readdir(root, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          const directory = path.resolve(root, entry.name);
          if (key(path.dirname(directory)) !== key(root) || seen.has(key(directory))) continue;
          seen.add(key(directory));
          if (key(await realpath(directory)) !== key(directory)) { result.skipped.push({ path: directory, reason: "目录包含链接" }); continue; }
          const info = await lstat(directory);
          if (!info.isDirectory() || info.isSymbolicLink()) continue;
          result.scannedDirectories++;
          const entries = volumes.get(info.dev) ?? [];
          entries.push({ directory, root, modified: info.mtimeMs, dev: info.dev, ino: info.ino });
          volumes.set(info.dev, entries);
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.failures.push(`${root}: ${String(error)}`); }
    }
    for (const entries of volumes.values()) {
      entries.sort((a, b) => b.modified - a.modified || a.directory.localeCompare(b.directory));
      const probe = entries[0].root;
      const initial = await disk(probe);
      if (!initial) { result.failures.push(`无法读取素材盘容量：${probe}`); continue; }
      if (initial.usedPercent < 80) { result.retainedDirectoryCount += entries.length; continue; }
      let protection: ReturnType<NonNullable<MaterialCleanupDependencies["openProtection"]>> | undefined;
      try {
        protection = this.deps.openProtection?.();
        const inUse = (directory: string) => {
          try {
            for (const p of this.deps.protectedPaths()) if (overlaps(directory, p)) return true;
            if (protection) for (const p of protection.paths()) if (overlaps(directory, p)) return true;
            return false;
          } catch (error) {
            throw new ProtectionError(String(error));
          }
        };
        for (const candidate of entries.slice().reverse()) {
          try {
            // Verify the absolute deletion target is still a direct child of the
            // same configured root; never follow a replaced junction or symlink.
            if (key(await realpath(candidate.root)) !== key(candidate.root)
              || key(path.dirname(candidate.directory)) !== key(candidate.root)
              || key(await realpath(candidate.directory)) !== key(candidate.directory)) continue;
            const current = await lstat(candidate.directory);
            if (!current.isDirectory() || current.isSymbolicLink() || current.mtimeMs !== candidate.modified || current.dev !== candidate.dev || current.ino !== candidate.ino) {
              result.skipped.push({ path: candidate.directory, reason: "扫描期间目录发生变化" }); continue;
            }
            if (inUse(candidate.directory)) {
              result.retainedDirectoryCount++;
              result.skipped.push({ path: candidate.directory, reason: "正在使用，暂不删除" }); continue;
            }
            result.planned.push(candidate.directory);
            if (!dryRun) {
              await this.deps.beforeDelete?.(candidate.directory);
              const finalInfo = await lstat(candidate.directory);
              if (key(await realpath(candidate.directory)) !== key(candidate.directory) || !finalInfo.isDirectory() || finalInfo.isSymbolicLink() || finalInfo.dev !== candidate.dev || finalInfo.ino !== candidate.ino || finalInfo.mtimeMs !== candidate.modified) {
                result.skipped.push({ path: candidate.directory, reason: "校验期间目录发生变化" }); continue;
              }
              // Recheck after every asynchronous inspection, immediately before removal.
              if (inUse(candidate.directory)) {
                result.retainedDirectoryCount++;
                result.skipped.push({ path: candidate.directory, reason: "校验期间任务开始使用，暂不删除" });
                continue;
              }
              await rm(candidate.directory, { recursive: true, force: true });
              result.deleted.push(candidate.directory);
            }
          } catch (error) {
            if (error instanceof ProtectionError) throw error;
            result.failures.push(`${candidate.directory}: ${String(error)}`);
          }
        }
      } catch (error) {
        result.failures.push(`无法确认素材占用情况，已停止清理：${String(error)}`);
      } finally { protection?.close(); }
      const remaining = await disk(probe);
      if (remaining) {
        if (!dryRun) result.reclaimedBytes += Math.max(0, remaining.availableBytes - initial.availableBytes);
        if (remaining.usedPercent >= 80) result.pressured.push(probe);
      }
    }
    this.deps.report(result);
    return result;
  }
}

export function isDownloadStorageError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /ENOSPC|no space left on device|disk.?full|(?:磁盘|硬盘)[^；。\n]{0,30}(?:不足|满|不够|用尽)|(?:本地|素材盘|下载盘|下载目录)[^；。\n]{0,20}(?:空间|容量)[^；。\n]{0,10}(?:不足|满|不够|用尽)|BAIDU_NETDISK_DISK_FULL/i.test(message);
}

export function baiduDownloadFailureReason(message: string) {
  if (isDownloadStorageError(message)) {
    if (message.includes("BAIDU_NETDISK_DISK_FULL")) return message;
    return `[BAIDU_NETDISK_DISK_FULL] 本地素材盘空间不足，百度网盘下载失败。请释放本地磁盘空间或更换素材目录后重试。原始原因：${message}`;
  }
  const capacityError = /(?:空间|容量|配额)[^；。\n]{0,20}(?:不足|已满|不够|用尽|超出|超过)|quota.{0,20}exceed|(?:网盘|云端|云盘)(?:已经|已)?满/i.test(message);
  const cloudSpace = /(?:百度网盘|网盘|云端|云盘)(?:的|云端)?(?:可用)?(?:存储)?(?:空间|容量|配额)|(?:网盘|云端|云盘)(?:已经|已)?满/.test(message);
  const cloudOperation = /保存分享到网盘|复制网盘|转存|\/(?:share\/transfer|api\/filemanager)/.test(message);
  if (message.includes("BAIDU_NETDISK_CLOUD_FULL")) return message;
  if (capacityError && (cloudSpace || cloudOperation)) {
    return `[BAIDU_NETDISK_CLOUD_FULL] 百度网盘云端空间不足，无法保存或转存素材。请清理百度网盘空间或扩容后重试。原始原因：${message}`;
  }
  // Unqualified “space insufficient” and ordinary client/network errors do not
  // identify which storage is full; retain the actual failure instead of guessing.
  return message;
}
