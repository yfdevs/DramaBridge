import { app, shell } from "electron";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AutomationLogger } from "@dramabridge/automation-logging";
import { matchLocalEpisodeIndex, resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { checkStudioInstall, makeStudioVideo, screenshotName, studioMessage } from "@dramabridge/dagouxiong-automation";
import type { MaterialHost } from "@dramabridge/wechat-drama-automation";
import { getDagouxiongInstallDir, getStudioArkKey } from "../../global-app-config";
import { splitEditingSeries } from "@dramabridge/video-separation";
import { preparePythonInstaller } from "../../../packages/youtube-automation/src/python-bootstrap";
import { emitIpcEvent, trpcIpc } from "../../ipc";
import { selectDirectory } from "../shared";

let running = false;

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

export const prepareTaskStudio: MaterialHost["studio"] = async (folder, clips, log, signal, resume) => {
  if (running) throw new Error("大狗熊录屏任务正在运行，请在测试任务完成后重试");
  running = true;
  try {
    const video = await makeStudioVideo({
      ...studioOptions(getDagouxiongInstallDir(), folder), ...resume, preparedClips: clips, signal, log,
      progress: () => {},
    });
    const screenshots = [undefined, 1, 2, 3, 4].map(n => path.join(path.dirname(video), screenshotName(n)));
    return { video, screenshots };
  } finally {
    running = false;
  }
};

export function registerStudioVideo(createLogger: () => AutomationLogger) {
  let lastOutput = "";
  trpcIpc.handle("wechat-drama:studio:reveal", () => {
    if (!lastOutput) throw new Error("还没有生成工作台录屏");
    shell.showItemInFolder(lastOutput);
  });
  trpcIpc.handle("wechat-drama:studio:record", async (event) => {
    if (running) throw new Error("大狗熊录屏任务正在运行");
    const logger = createLogger().child({ context: { taskId: randomUUID() } });
    running = true;
    try {
      const install = getDagouxiongInstallDir();
      await checkStudioInstall(install);
      const root = await selectDirectory(event, {
        title: "选择剧目目录（整剧按 61 秒切片，优先擦除前四段，剩余片段后台切割）",
        properties: ["openDirectory"],
      });
      if (!root) return null;
      logger.info("剧创 · 开始生成工作台视频", { directory: root });
      let stage = 0;
      const output = await makeStudioVideo({
        log: (level, message) => logger[level]("剧创 · " + message),
        ...studioOptions(install, root),
        onStage: (next) => { stage = next; },
        progress: (message) => emitIpcEvent("wechat-drama:studio:progress", {
          title: path.basename(root), stage, message,
        }),
      });
      logger.info("剧创 · 整剧切片、工作台录屏和 5 张截图已完成", { output });
      lastOutput = output;
      shell.showItemInFolder(output);
      return output;
    } catch (error) {
      const reason = studioMessage(error);
      logger.error("剧创 · 任务未完成，" + reason);
      throw new Error(reason);
    } finally {
      await logger.flush().catch(() => {});
      running = false;
    }
  });
}
