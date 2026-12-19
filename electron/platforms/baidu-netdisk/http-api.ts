import type Database from "better-sqlite3";
import { releaseLocalMaterial } from "@dramabridge/media-assets";
import { openAutomationDatabase } from "../../storage/database";
import { BaiduNetdiskExternalTasksRepository } from "../../storage/baidu-netdisk/external-tasks-repository";
import { resolveGlobalPlatformDirectories } from "../../global-app-config";
import { baiduDownloadMaterialRoot } from "./material-location";
import { ExternalDownloads } from "./external-downloads";
import { downloadResultAvailable } from "./download-result-available";
import {
  createExternalDownloadRoutes,
  postExternalDownloadCallback,
} from "./external-download-routes";
import {
  ensureBaiduNetdiskShareDownloaded,
  getBaiduNetdiskApiStatus,
  startBaiduNetdiskApiCdp,
  controlExternalBaiduNetdiskDownload,
  getExternalBaiduNetdiskDownloadRecord,
} from "./index";

/** Side effects are initialized lazily, so the default-off setting opens no database or socket. */
export function createBaiduNetdiskHttpApi() {
  let database: Database.Database | undefined;
  let downloads: ExternalDownloads | undefined;
  const manager = () => {
    if (downloads) return downloads;
    database = openAutomationDatabase().database;
    downloads = new ExternalDownloads(
      new BaiduNetdiskExternalTasksRepository(database),
      async (request, signal, requesterPlatform) => {
        signal.throwIfAborted();
        const root = resolveGlobalPlatformDirectories("external-api", {
          runDataDir: "",
          localMaterialRoot: "",
        }).localMaterialRoot;
        if (!root) throw new Error("请先在全局配置中设置素材目录");
        const record = await ensureBaiduNetdiskShareDownloaded({
          shareText: request.shareText,
          resourceName: request.resourceName,
          episodeCount: request.episodeCount,
          inferEpisodeCount: request.inferEpisodeCount,
          downloadEpisodeVideos: request.downloadEpisodeVideos,
          downloadAssetMaterials: request.downloadAssetMaterials,
          requiredPosterImages: request.requiredPosterImages,
          requesterPlatform: requesterPlatform ?? "external-api",
          localEpisodeVideoRoot: baiduDownloadMaterialRoot(root, request.shareText, requesterPlatform),
          timeoutMs: request.timeoutSeconds * 1_000,
          signal,
        });
        // The queue protects the files after handoff. The callback cannot cross IPC.
        releaseLocalMaterial(record);
        if (record.state !== "completed") throw new Error(record.error || "下载未通过完成校验");
        return {
          downloadRecordId: record.id,
          localPath: record.localPath,
          episodeCount: record.episodeCount,
          skippedExisting: record.skippedExisting,
        };
      },
      postExternalDownloadCallback,
      1_000,
      downloadResultAvailable,
      5,
    );
    return downloads;
  };

  const operations = {
    manager,
    status: getBaiduNetdiskApiStatus,
    start: startBaiduNetdiskApiCdp,
    control: (task, action, assertCurrent) => controlExternalBaiduNetdiskDownload(
      task.request, action, task.requesterPlatform ?? "external-api", assertCurrent,
    ),
    progress: (task) => {
      const record = getExternalBaiduNetdiskDownloadRecord(task.request, task.requesterPlatform ?? "external-api");
      return record?.state === "downloading"
        ? {
            percent: record.progressPercent,
            transferredBytes: record.transferredBytes,
            totalBytes: record.totalBytes,
            speedText: record.speedText,
            nativeStatus: record.nativeStatus,
            // Re-reading a cached status must not reset the worker's stall timer.
            localActivityAt: record.nativeStatus?.startsWith("本地文件仍在变化") ? record.updatedAt : undefined,
            message: /^(网盘|本地文件|正在核对|已提交下载)/.test(record.nativeStatus ?? "") ? record.nativeStatus : undefined,
          }
        : undefined;
    },
  } satisfies Parameters<typeof createExternalDownloadRoutes>[0];
  return {
    handler: createExternalDownloadRoutes(operations),
    operations,
    initialize: () => {
      manager();
    },
    close: () => {
      downloads?.close();
      // Active workflows may still be unwinding; their finalizers use the database.
      // Electron closes the connection when the process exits.
    },
  };
}
