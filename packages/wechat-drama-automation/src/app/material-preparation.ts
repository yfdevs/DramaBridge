import { createHash } from "node:crypto";
import { constants, copyFile, lstat, mkdir, readFile, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { safeFileName } from "@dramabridge/file-utils";
import {
  findLocalEpisodeVideos, listClassifiedEngineeringImages, releaseLocalMaterial,
} from "@dramabridge/media-assets";
import type { EnsureBaiduNetdiskResource } from "./runtime.js";

export type MaterialTask = {
  accountTaskId: number; videoAccountId: string; originalTitle: string;
  episodeCount: number; shareText: string;
};
type Stamp = { name: string; identity: string };
export type StudioMaterials = {
  episodeVideos: string[];
  jianying: string[];
  juchuang: string[];
  aiProductionVideo: string;
};
export type MaterialCheckpoint = {
  resource: string;
  originals?: Stamp[];
  cuts?: Stamp[];
  erased?: Stamp[];
  jianying?: string[];
  result?: StudioMaterials;
};
type Log = (level: "info" | "warn" | "error", message: string) => void;
type Classification = Parameters<typeof listClassifiedEngineeringImages>[0];
export interface MaterialHost {
  root: string;
  requiredImages: number;
  download: EnsureBaiduNetdiskResource;
  aiClient?: Classification["aiClient"];
  classifyLocally?: Classification["classifyLocally"];
  imageCache: string;
  checkStudio?(): Promise<unknown>;
  load(key: string): MaterialCheckpoint | undefined;
  save(key: string, value: MaterialCheckpoint): void;
  split(folder: string, episodes: { index: number; file: string }[], progress: (message: string) => void): Promise<string[]>;
  studio(folder: string, clips: string[], log: Log, signal: AbortSignal, resume: {
    erasedFolder?: string;
    onErased(folder: string): Promise<void>;
  }): Promise<{ video: string; screenshots: string[] }>;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const stat = (file: string) => lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
});

async function requireDirectory(dir: string) {
  const info = await stat(dir);
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error("素材目录不存在或为链接 " + dir);
}

async function identity(file: string) {
  const info = await stat(file);
  if (!info) return undefined;
  if (!info.isFile() || info.size === 0n) throw new Error("无效素材 " + file);
  return [info.dev, info.ino, info.size, info.mtimeNs].join(":");
}

async function snapshot(folder: string, file: string): Promise<Stamp> {
  const name = path.relative(folder, file);
  if (!name || path.isAbsolute(name) || name.startsWith("..")) throw new Error("素材超出当前剧目目录");
  await requireDirectory(path.dirname(file));
  const value = await identity(file);
  if (!value) throw new Error("素材不存在 " + file);
  return { name, identity: value };
}

async function verifyFiles(files: string[]) {
  for (const file of files) if (!await identity(file)) throw new Error("缺少已准备的素材 " + file);
}

async function erasedInventory(folder: string, dir: string) {
  if (!/^erased(?:-\d+)?$/.test(path.relative(folder, dir))) throw new Error("擦除目录不在本剧目录内");
  await requireDirectory(dir);
  const names = (await readdir(dir)).filter(file => /\.(mp4|mov|mkv|webm|m4v)$/i.test(file)).sort();
  if (names.length !== 4) throw new Error("擦除成片数量异常");
  return Promise.all(names.map(name => snapshot(folder, path.join(dir, name))));
}

async function collectImages(folder: string, images: string[]) {
  const dir = path.join(folder, "jianying");
  if (!await stat(dir)) await mkdir(dir);
  await requireDirectory(dir);
  return Promise.all(images.map(async (file, i) => {
    const target = path.join(dir, "剪映_" + String(i + 1).padStart(2, "0") + path.extname(file));
    if (!await stat(target)) await copyFile(file, target, constants.COPYFILE_EXCL);
    else if (!await identity(target) || !(await readFile(target)).equals(await readFile(file)))
      throw new Error("剪映目录存在不同内容的同名文件 " + target);
    return target;
  }));
}

// Persist both inventories before publishing. An interrupted rename or cleanup
// resumes from the verified cuts, never by cutting those cuts a second time.
async function publish(folder: string, state: MaterialCheckpoint, signal: AbortSignal) {
  const final = path.join(folder, "episodes");
  const staging = path.join(folder, "split-61s");
  const cuts = state.cuts!;
  const files = cuts.map((_, i) => path.join(final, "第" + (i + 1) + "集.mp4"));
  if (files.length < 4) throw new Error("未生成四段完整切片");
  if (!await stat(final)) {
    await requireDirectory(staging);
    signal.throwIfAborted();
    await rename(staging, final);
  }
  await requireDirectory(final);
  for (const [i, file] of files.entries()) {
    if (await identity(file) !== cuts[i].identity) throw new Error("切片缺失或已变化，停止替换 " + file);
  }
  const pending: Stamp[] = [];
  for (const original of state.originals ?? []) {
    const parts = original.name.split(/[\\/]/);
    if (parts.length > 2 || (parts.length === 2 && !["成片", "成品", "视频", "正片"].includes(parts[0]))
      || parts.some(p => !p || p === "." || p === ".." || p.includes(":")))
      throw new Error("原视频路径不属于本次下载");
    const file = path.join(folder, ...parts);
    await requireDirectory(path.dirname(file));
    const current = await identity(file);
    if (!current) continue;
    if (current !== original.identity) throw new Error("原视频已变化，停止替换 " + file);
    pending.push(original);
  }
  for (const original of pending) {
    signal.throwIfAborted();
    const file = path.join(folder, original.name);
    await requireDirectory(folder);
    await requireDirectory(path.dirname(file));
    if (await identity(file) !== original.identity) throw new Error("原视频已变化，停止删除 " + file);
    await unlink(file);
  }
  return files;
}

export async function prepareWechatMaterials(
  task: MaterialTask, host: MaterialHost, log: Log, signal: AbortSignal,
): Promise<StudioMaterials> {
  signal.throwIfAborted();
  const title = task.originalTitle.trim();
  const name = safeFileName(title, { replacement: "_" });
  if (!title || !task.shareText.trim() || !Number.isSafeInteger(task.episodeCount) || task.episodeCount < 1)
    throw new Error("视频号任务缺少剧名、百度网盘链接或有效集数");
  if (!path.isAbsolute(host.root) || name === "." || name === ".." || path.basename(name) !== name)
    throw new Error("视频号素材目录无效");
  const root = path.join(host.root, "wechat-video");
  const folder = path.join(root, name);
  const key = digest(folder.toLowerCase());
  const resource = digest(JSON.stringify([title, task.shareText.trim(), task.episodeCount]));
  await mkdir(root, { recursive: true });
  await requireDirectory(root);
  let previous = host.load(key);
  if (await stat(folder)) {
    await requireDirectory(folder);
    if (!previous && (await readdir(folder)).length) throw new Error("剧目目录已有未登记的文件，请先移走以免覆盖 " + folder);
    if (previous && previous.resource !== resource) throw new Error("同名剧目的百度资源或集数已变化，请先移走旧目录 " + folder);
  } else {
    previous = undefined;
    await mkdir(folder);
  }
  const state: MaterialCheckpoint = previous ?? { resource };
  const save = () => host.save(key, state);
  if (!previous) save();
  const progress = (message: string) => log("info", message);
  let download: unknown;
  try {
    if (!state.result) await host.checkStudio?.();
    signal.throwIfAborted();
    if (!state.cuts) {
      progress("下载百度资源至 " + folder);
      download = await host.download({
        shareText: task.shareText, resourceName: name, localEpisodeVideoRoot: root,
        episodeCount: task.episodeCount, discoverProofs: "ownership", signal,
        requiredOwnership: { minimumImages: host.requiredImages },
      });
      await requireDirectory(root);
      await requireDirectory(folder);
      const episodes = await findLocalEpisodeVideos({ localEpisodeVideoRoot: root, resourceName: name });
      if (episodes.length !== task.episodeCount || episodes.some((e, i) => e.index !== i + 1))
        throw new Error("百度原集不完整或集号重复，保留原视频");
      const originals = await Promise.all(episodes.map(e => snapshot(folder, e.file)));
      if (!state.jianying || state.jianying.length < host.requiredImages) {
        progress("按图片内容识别剪映工程截图");
        const classified = await listClassifiedEngineeringImages({
          root, resourceName: name, signal, aiClient: host.aiClient, classifyLocally: host.classifyLocally,
          outputDir: host.imageCache, onlyKind: "jianying", maxConfirmedFiles: host.requiredImages,
          candidatePriority: file => /剪映|capcut/iu.test(path.basename(file)) ? 0 : 1,
          onClassificationProgress: ({ file, kind, source }) => progress(
            (source === "ai" ? "模型识图 " : "本地识图 ") + path.basename(file) + " · " +
            (kind === "jianying" ? "剪映" : "未选用")),
        });
        const images = classified.map(item => item.material.file);
        if (images.length < host.requiredImages)
          throw new Error("剪映截图不足，需要 " + host.requiredImages + " 张，识别到 " + images.length + " 张");
        state.jianying = await collectImages(folder, images);
        progress("剪映截图已保存至 " + path.join(folder, "jianying"));
        save();
      }
      await verifyFiles(state.jianying);
      if (await stat(path.join(folder, "episodes"))) throw new Error("目标 episodes 已存在，停止替换");
      const staging = path.join(folder, "split-61s");
      if (await stat(staging)) await requireDirectory(staging);
      signal.throwIfAborted();
      progress("开始整剧切片，原集 " + episodes.length + " 集");
      const files = await host.split(folder, episodes, message => {
        // The splitter awaits each progress callback between clips.
        signal.throwIfAborted();
        progress(message);
      });
      signal.throwIfAborted();
      if (files.length < 4 || files.some((file, i) => file !== path.join(staging, "第" + (i + 1) + "集.mp4")))
        throw new Error("整剧切片路径或顺序异常，保留原视频");
      const cuts = await Promise.all(files.map(file => snapshot(staging, file)));
      const allowed = new Set([...cuts.map(c => c.name), ".video-separation-manifest.json"]);
      if ((await readdir(staging)).some(name => !allowed.has(name))) throw new Error("切片目录有额外文件，保留原视频");
      for (const original of originals) {
        if (await identity(path.join(folder, original.name)) !== original.identity)
          throw new Error("原视频已变化，停止替换 " + original.name);
      }
      state.originals = originals;
      state.cuts = cuts;
      save();
    }
    await requireDirectory(root);
    await requireDirectory(folder);
    signal.throwIfAborted();
    if (!state.jianying || state.jianying.length < host.requiredImages) throw new Error("剪映截图数量不满足当前配置");
    await verifyFiles(state.jianying);
    const episodeVideos = await publish(folder, state, signal);
    if (state.originals) {
      delete state.originals;
      save();
      progress("原集已替换为 " + episodeVideos.length + " 段，目录 " + path.join(folder, "episodes"));
    }
    if (state.result && await verifyFiles([...state.result.juchuang, state.result.aiProductionVideo])
      .then(() => true, () => false)) {
      progress("复用已完成的剧创截图和 AI 制作证明视频");
      return state.result;
    }
    signal.throwIfAborted();
    let erasedFolder: string | undefined;
    if (state.erased?.length === 4) {
      const dir = path.dirname(path.join(folder, state.erased[0].name));
      const current = await erasedInventory(folder, dir).catch(() => undefined);
      if (current && current.every((entry, i) => entry.name === state.erased![i].name && entry.identity === state.erased![i].identity))
        erasedFolder = dir;
    }
    progress(erasedFolder ? "复用已擦除的四段视频，继续准备剧创材料" : "仅用前四段擦除字幕并生成剧创材料");
    const { video, screenshots } = await host.studio(folder, episodeVideos.slice(0, 4), log, signal, {
      erasedFolder,
      async onErased(dir) {
        state.erased = await erasedInventory(folder, dir);
        save();
      },
    });
    if (screenshots.length !== 5 || new Set(screenshots).size !== 5) throw new Error("剧创截图不完整");
    await verifyFiles([video, ...screenshots]);
    state.result = { episodeVideos, jianying: state.jianying, juchuang: screenshots, aiProductionVideo: video };
    save();
    return state.result;
  } finally {
    releaseLocalMaterial(download);
  }
}
