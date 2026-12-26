import { app, BrowserWindow, dialog, safeStorage, shell, type OpenDialogOptions } from "electron";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import PQueue from "p-queue";
import type { AutomationLogger } from "@dramabridge/automation-logging";
import { matchLocalEpisodeIndex, releaseLocalMaterial, resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { safeFileName } from "@dramabridge/file-utils";
import { parseBaiduNetdiskShareText } from "@dramabridge/baidu-netdisk-automation/download-baidu-folder";
import { checkStudioInstall, makeStudioVideo, screenshotName, studioMessage } from "@dramabridge/dagouxiong-automation";
import type { MaterialHost } from "@dramabridge/wechat-drama-automation";
import { getDagouxiongInstallDir, getGlobalMaterialDirectory, getStudioArkKey } from "../../global-app-config";
import { splitEditingSeries } from "@dramabridge/video-separation";
import { preparePythonInstaller } from "../../../packages/youtube-automation/src/python-bootstrap";
import { emitIpcEvent, trpcIpc } from "../../ipc";
import { openAutomationDatabase } from "../../storage/database";
import { StudioJobRepository } from "../../storage/dagouxiong-jobs";
import { StudioQueue, type RecordVideo } from "./studio-queue";
import { ensureBaiduNetdiskShareDownloaded, type BaiduNetdiskDownloadRecord } from "../baidu-netdisk";

// Manual recordings and WeChat material preparation use the same workbench.
const studioWorker = new PQueue({ concurrency: 1 });

function studioOptions(install: string, root: string) {
  return {
    install, root, getArkKey: getStudioArkKey, split: splitEditingSeries,
    environmentRoot: path.join(app.getPath("userData"), "subtitle-removal"),
    prepareInstaller: preparePythonInstaller,
    matchEpisode: matchLocalEpisodeIndex,
    runtimeRoot: app.isPackaged
      ? path.join(process.resourcesPath, "subtitle-removal")
      : path.join(app.getAppPath(), "packages", "subtitle-removal"),
    ffmpeg: resolveFfmpegExecutablePath(),
  };
}

export const checkTaskStudio = () => checkStudioInstall(getDagouxiongInstallDir());

export const prepareTaskStudio: MaterialHost["studio"] = (folder, clips, log, signal, resume) =>
  studioWorker.add(async () => {
    // Let makeStudioVideo finish closing the workbench even on cancellation.
    signal.throwIfAborted();
    const video = await makeStudioVideo({
      ...studioOptions(getDagouxiongInstallDir(), folder), ...resume, preparedClips: clips, signal, log,
      progress: () => {},
    });
    const screenshots = [undefined, 1, 2, 3, 4].map(n => path.join(path.dirname(video), screenshotName(n)));
    return { video, screenshots };
  });

export function registerStudioVideo(createLogger: () => AutomationLogger) {
  let queue: StudioQueue | undefined;
  function getQueue() {
    if (queue) return queue;
    const { database } = openAutomationDatabase();
    try {
      const repository = new StudioJobRepository(database, safeStorage);
      queue = new StudioQueue(studioWorker, record, jobs => emitIpcEvent("wechat-drama:studio:jobs", jobs), repository);
      app.once("before-quit", () => queue?.shutdown());
      app.once("will-quit", () => database.close());
      return queue;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  const record: RecordVideo = async ({ id, root, shareText, signal, erasedFolder, onErased }, progress) => {
    const logger = createLogger().child({ context: { taskId: id } });
    let download: BaiduNetdiskDownloadRecord | undefined;
    try {
      if (shareText) {
        progress(-1, "正在下载并校验百度网盘剧集");
        download = await ensureBaiduNetdiskShareDownloaded({
          requesterPlatform: "dagouxiong", signal,
          shareText, resourceName: path.basename(root), localEpisodeVideoRoot: path.dirname(root),
          inferEpisodeCount: true, downloadEpisodeVideos: true, downloadAssetMaterials: false,
        });
        signal.throwIfAborted();
        if (download.state !== "completed" || !download.localPath) {
          throw new Error(download.error || "百度网盘剧集未通过下载校验");
        }
        root = download.localPath;
        progress(0, "剧集已下载，正在启动工作台");
      }
      logger.info("剧创 · 开始生成工作台视频", { directory: root });
      let stage = 0;
      const output = await makeStudioVideo({
        log: (level, message) => { if (!signal.aborted) logger[level]("剧创 · " + message); },
        ...studioOptions(getDagouxiongInstallDir(), root),
        signal, erasedFolder: erasedFolder && existsSync(erasedFolder) ? erasedFolder : undefined, onErased,
        onStage: (next) => { stage = next; },
        progress: (message, fraction) => progress(stage, message, fraction),
      });
      signal.throwIfAborted();
      logger.info("剧创 · 整剧切片、工作台录屏和 5 张截图已完成", { output });
      if (!getQueue().list().some(job => job.status === "queued")) shell.showItemInFolder(output);
      return output;
    } catch (error) {
      if (signal.aborted) logger.info("剧创 · 任务已停止", { directory: root });
      else logger.error("剧创 · 任务未完成，" + studioMessage(error), { directory: root });
      throw error;
    } finally {
      releaseLocalMaterial(download);
      await logger.flush().catch(() => {});
    }
  };

  trpcIpc.handle("wechat-drama:studio:list", () => getQueue().list());
  trpcIpc.handle("wechat-drama:studio:pause", (_, id: string) => getQueue().pause(id));
  trpcIpc.handle("wechat-drama:studio:resume", (_, id: string) => getQueue().resume(id));
  trpcIpc.handle("wechat-drama:studio:remove", (_, id: string) => getQueue().remove(id));
  trpcIpc.handle("wechat-drama:studio:retry", (_, id: string) => getQueue().retry(id));
  trpcIpc.handle("wechat-drama:studio:clear-history", () => getQueue().clearHistory());
  trpcIpc.handle("wechat-drama:studio:reveal", (_, id: string) => shell.showItemInFolder(getQueue().output(id)));
  trpcIpc.handle("wechat-drama:studio:add-baidu", async (_, input: { shareText: string; title: string }) => {
    if (typeof input?.shareText !== "string" || typeof input.title !== "string") throw new Error("请输入百度网盘分享链接");
    if (!input.title.trim()) throw new Error("请输入剧名");
    const share = parseBaiduNetdiskShareText(input.shareText);
    if (!/^[a-zA-Z0-9]{4}$/u.test(share.pwd)) throw new Error("百度网盘提取码须为 4 位字母或数字");
    const url = new URL(share.link);
    const shareId = createHash("sha256").update(url.pathname.replace(/\/+$/u, "")).digest("hex").slice(0, 16);
    url.searchParams.set("pwd", share.pwd);
    const title = safeFileName(input.title, { replacement: "_" });
    const root = path.resolve(getGlobalMaterialDirectory(), "dagouxiong", shareId, title);
    await checkTaskStudio();
    return getQueue().addBaidu(root, url.href);
  });

  let selecting = false;
  trpcIpc.handle("wechat-drama:studio:add", async event => {
    if (selecting) throw new Error("请先完成当前目录选择");
    selecting = true;
    try {
      await checkTaskStudio();
      const parent = BrowserWindow.fromWebContents(event.sender);
      const options: OpenDialogOptions = {
        title: "选择剧目目录（可多选，每个目录一部剧）",
        properties: ["openDirectory", "multiSelections"],
      };
      const result = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options));
      return getQueue().add(result.canceled ? [] : result.filePaths);
    } catch (error) {
      const reason = studioMessage(error);
      const logger = createLogger();
      logger.error("剧创 · 任务未完成，" + reason);
      await logger.flush().catch(() => {});
      throw new Error(reason, { cause: error });
    } finally {
      selecting = false;
    }
  });
}
