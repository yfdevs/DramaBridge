import { launchBackgroundStudio } from "./background.js";
import { prepareSubtitleRuntime, type Installer } from "@dramabridge/subtitle-removal";
import { mkdir, stat } from "node:fs/promises";
import { eraseClips, eraseFirstFour, splitFirstFour, withSeriesCuts, type EraseOptions, type SeriesSplit } from "./episodes.js";
export { screenshotName } from "./studio.js";
export { findVideos } from "./episodes.js";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Browser, type Page } from "playwright";
import { captureScreenshots, prepare, tour } from "./studio.js";
import { record } from "./record.js";
import { installPointer } from "./pointer.js";
import { ensureStudioKey } from "./settings.js";
import { studioMessage, type StudioLog } from "./log.js";
export { studioMessage, type StudioLog } from "./log.js";

async function openStudio(browser: Browser, getArkKey?: () => string) {
  for (let i = 0; i < 120; i++) {
    const page = browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((p) => /^http:\/\/127\.0\.0\.1:\d+\/workbench\b/.test(p.url()));
    if (page) {
      page.setDefaultTimeout(15000);
      // Electron awaits the dashboard's loadURL before it can show the window.
      await page.waitForLoadState("load", { timeout: 60000 });
      await page.bringToFront();
      if (getArkKey) await ensureStudioKey(page, getArkKey);
      await page.goto(new URL("/ai-studio", page.url()).href, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
      return page;
    }
    await sleep(250);
  }
  throw new Error("大狗熊启动超时，请检查工作台是否能正常打开");
}

export async function makeStudioVideo(options: Omit<EraseOptions, "split"> & {
  split: SeriesSplit;
  preparedClips?: string[];
  erasedFolder?: string;
  onStage?: (stage: 1 | 2 | 3) => void;
  onErased?: (dir: string) => Promise<void>;
  install: string;
  getArkKey: () => string;
  ffmpeg: string;
  environmentRoot: string;
  prepareInstaller: Installer;
}) {
  const { root, progress: notify, split, install, getArkKey, log: sink, ...media } = options;
  media.signal?.throwIfAborted();
  const log: StudioLog = (level, message) => sink?.(level, studioMessage(message));
  const now = new Date();
  const stamp = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 19)
    .replace("T", "_")
    .replace(/:/g, "-");
  const outputDir = path.join(root, "工作台录屏_" + stamp);
  const output = path.join(outputDir, path.basename(root) + "-工作台录屏.mp4");
  notify("正在启动大狗熊并检查模型密钥");
  log("info", "正在后台启动大狗熊并检查模型密钥");
  return withSeriesCuts(split, notify, ({ split, progress }) => withStudio(install, async (page) => {
    await page.locator("#apiDot.ready").waitFor({ state: "attached" }).catch(() => {
      throw new Error("大狗熊未加载模型密钥，请检查头像 → API 设置并重试。");
    });
    media.signal?.throwIfAborted();
    options.onStage?.(1);
    let folder = media.erasedFolder;
    if (!folder) {
      const runtime = await prepareSubtitleRuntime({ ...media, progress });
      media.signal?.throwIfAborted();
      folder = media.preparedClips
        ? await eraseClips(root, media.preparedClips, { ...media, progress, log, ...runtime })
        : await eraseFirstFour({ ...media, root, split, progress, log, ...runtime });
      await media.onErased?.(folder);
    } else if (!media.preparedClips) {
      // A manual pause can interrupt the background cuts after erasure.
      // Reuse verified cuts and schedule the unfinished tail again.
      await splitFirstFour({ ...media, root, split, progress, log });
    }
    media.signal?.throwIfAborted();
    log("info", "四段字幕擦除完成，输出目录 " + folder);
    options.onStage?.(2);
    progress("正在导入擦除后的四集");
    const plan = await prepare(page, folder, progress, log, media.signal);
    media.signal?.throwIfAborted();
    const pointer = await installPointer(page);
    await mkdir(outputDir);
    options.onStage?.(3);
    progress("后台录制资产和第 " + plan.episodes.map((e) => e.number).join("、") + " 集");
    await record(page, options.ffmpeg, output, () => tour(page, plan, pointer), media.signal);
    media.signal?.throwIfAborted();
    log("info", "录屏已保存到 " + output);
    try {
      await captureScreenshots(page, plan, outputDir, (message, fraction) => {
        media.signal?.throwIfAborted();
        progress(message, fraction);
      });
      log("info", "人物资产和前四集截图已保存到 " + outputDir);
    } catch (error) {
      throw new Error(
        "视频已保存到 " +
          outputDir +
          "，截图未完成。" +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    return output;
  }, getArkKey), log, media.signal);
}

export async function checkStudioInstall(install: string) {
  if (!install.trim()) throw new Error("请先在“全局配置 → 文件与网盘 → 大狗熊工作台”中选择安装目录并保存");
  const cwd = path.join(install, "app", "runtime");
  const executable = path.join(cwd, "electron.exe");
  if (!path.isAbsolute(install) || !(await stat(executable).catch(() => null))?.isFile()) {
    throw new Error("未找到大狗熊启动程序 " + executable + "，请在全局配置中重新选择包含 app 文件夹的安装目录");
  }
  return cwd;
}

export async function withStudio<T>(install: string, run: (page: Page) => Promise<T>, getArkKey?: () => string) {
  const cwd = await checkStudioInstall(install);
  const studio = launchBackgroundStudio(cwd);
  let browser: Browser | undefined;
  let page: Page | undefined;
  try {
    browser = await chromium.connectOverCDP(await studio.endpoint, { timeout: 15000 });
    page = await openStudio(browser, getArkKey);
    return await run(page);
  } finally {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await studio.close();
  }
}
