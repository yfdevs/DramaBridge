import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { removeSubtitles } from "@dramabridge/subtitle-removal";
import { stageLogger, type StudioLog } from "./log.js";

export interface EraseOptions {
  root: string;
  signal?: AbortSignal;
  runtimeRoot: string;
  python?: string;
  modelDir?: string;
  matchEpisode: (name: string, title: string) => number | undefined;
  split: (folder: string, episodes: { index: number; file: string }[], seconds: number, count: number,
          progress: (message: string) => void) => Promise<{ outputs: string[] }>;
  progress: (message: string, stageFraction?: number) => void;
  log?: StudioLog;
}

const video = /\.(mp4|mov|mkv|webm|m4v)$/i;

type Progress = EraseOptions["progress"];
export type SeriesSplit = (...args: [...Parameters<EraseOptions["split"]>, Progress]) =>
  Promise<{ outputs: string[]; background?: Promise<unknown> }>;

// Keep the foreground independent of slow or failed later cuts. Always drain
// the background job before the IPC handler releases its lock and progress UI.
export async function withSeriesCuts(
  split: SeriesSplit, notify: Progress,
  run: (foreground: Pick<EraseOptions, "split" | "progress">) => Promise<string>,
  log: StudioLog = () => {},
  signal?: AbortSignal,
) {
  let main = "", tail = "";
  let fraction: number | undefined;
  const update = () => notify([main, tail].filter(Boolean).join(" · "), fraction);
  const primaryLog = stageLogger(log), backgroundLog = stageLogger(log);
  const progress: Progress = (message, value) => {
    main = message;
    fraction = value;
    primaryLog(main);
    update();
  };
  const report = (message: string) => {
    signal?.throwIfAborted();
    tail = "后台" + message;
    backgroundLog(tail);
    update();
  };
  let pending: Promise<void> | undefined;
  let failure = "";
  let output = "", foregroundError = "";
  try {
    output = await run({
      progress,
      split: async (...args) => {
        const { outputs, background } = await split(...args, report);
        pending = background?.then(
          () => { tail = ""; log("info", "整剧切片完成"); update(); },
          error => {
            if (signal?.aborted) return;
            failure = "后台切片失败，" + (error instanceof Error ? error.message : String(error));
            log("error", failure);
            tail = "后台切片失败";
            update();
          },
        );
        return { outputs };
      },
    });
  } catch (error) {
    foregroundError = error instanceof Error ? error.message : String(error);
    if (!signal?.aborted) log("error", foregroundError);
  }
  if (pending) {
    if (tail && !signal?.aborted) progress(foregroundError ? "工作台处理失败" : "录屏已保存");
    await pending;
  }
  signal?.throwIfAborted();
  if (failure) throw new Error((foregroundError || "录屏已保存到 " + output) + "\n" + failure);
  if (foregroundError) throw new Error(foregroundError);
  return output;
}
const generated = /^(?:erased(?:-\d+)?$|split-61s$|工作台录屏_)/i;

async function videosIn(folder: string) {
  return (await readdir(folder, { withFileTypes: true }))
    .filter((file) => file.isFile() && video.test(file.name))
    .map((file) => file.name);
}

export async function findVideos(root: string, isEpisode: (name: string) => boolean = () => true) {
  if (generated.test(path.basename(root))) throw new Error("请选择原始剧集目录");
  const names = await videosIn(root);
  if (names.some(isEpisode)) return root;
  const folders: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || generated.test(entry.name)) continue;
    const child = path.join(root, entry.name);
    if ((await videosIn(child)).some(isEpisode)) folders.push(child);
  }
  if (!folders.length && names.length === 1) return root;
  if (folders.length !== 1) throw new Error("请直接选择包含带集号视频的剧集目录");
  return folders[0];
}

async function createOutput(folder: string) {
  for (let i = 1; ; i++) {
    const dir = path.join(folder, i === 1 ? "erased" : "erased-" + i);
    try {
      await mkdir(dir);
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export async function splitFirstFour(options: EraseOptions) {
  const { root, matchEpisode, progress } = options;
  progress("正在定位前 244 秒素材");
  function episodeNumber(name: string) {
    const explicit = /第\s*(\d+)\s*集/u.exec(name);
    return explicit ? Number(explicit[1])
      : matchEpisode(name.replace(video, ".mp4"), path.basename(root));
  }
  const folder = await findVideos(root, name => (episodeNumber(name) ?? 0) > 0);
  const names = await videosIn(folder);
  const episodes = names.map(name => ({
    file: path.join(folder, name),
    index: names.length === 1 ? 1 : episodeNumber(name) ?? 0,
  })).filter(item => item.index > 0).sort((a, b) => a.index - b.index);
  if (!episodes.length) throw new Error("未识别到带集号的视频");
  options.signal?.throwIfAborted();
  const { outputs: inputs } = await options.split(folder, episodes, 61, 4, message => {
    options.signal?.throwIfAborted();
    progress(message);
  });
  return { folder, inputs };
}

export async function eraseFirstFour(options: EraseOptions, erase = removeSubtitles) {
  const { folder, inputs } = await splitFirstFour(options);
  return eraseClips(folder, inputs, options, erase);
}

export async function eraseClips(folder: string, inputs: string[], options: Pick<EraseOptions,
  "runtimeRoot" | "progress" | "log" | "modelDir" | "python" | "signal">, erase = removeSubtitles) {
  const { runtimeRoot, progress } = options;
  options.signal?.throwIfAborted();
  if (inputs.length !== 4) throw new Error("未获得四段完整的 61 秒视频，无法生成工作台录屏");

  const outputDir = await createOutput(folder);
  progress("正在加载字幕检测模型");
  const results = await erase(inputs, {
    runtimeRoot, python: options.python, modelDir: options.modelDir, outputDir, includeClean: true, signal: options.signal,
    onProgress({ index, frames, total, fps, device, detector, encoder }) {
      const percent = total > 0 && frames * 100 >= total
        ? Math.min(99, Math.floor(frames * 100 / total)) + "%"
        : frames + " 帧";
      const speed = fps > 0 ? " · " + fps.toFixed(1) + " 帧/秒" : "";
      const stages = detector && encoder ? ` · 检测 ${detector} · 编码 ${encoder}` : "";
      const fraction = (index + (total > 0 ? Math.min(1, frames / total) : 0)) / inputs.length;
      progress(`擦除第 ${index + 1}/4 段 · ${percent} · ${device.toUpperCase()}${speed}${stages}`, fraction);
    },
  });
  const outputs = new Set<string>();
  for (const [i, input] of inputs.entries()) {
    const result = results[i];
    if (!result || result.input !== input || result.status !== "completed") {
      const reason = result?.status === "failed" ? result.error : "缺少有效成片";
      throw new Error(path.basename(input) + " 擦除失败，已停止导入。" + reason);
    }
    const file = await stat(result.output);
    if (!file.isFile() || !file.size || path.dirname(result.output) !== outputDir)
      throw new Error("擦除输出异常 " + result.output);
    options.log?.("info", "第" + (i + 1) + "段擦除完成，共 " + result.frames + " 帧，修复 " +
      result.repairedFrames + " 帧，设备 " + (result.devices?.join("、") || "未触发修复"));
    if (result.fallback) options.log?.("warn", result.fallback);
    outputs.add(result.output);
  }
  const files = await videosIn(outputDir);
  if (files.length !== 4 || !files.every((name) => outputs.has(path.join(outputDir, name))))
    throw new Error("擦除目录与预期四集不一致，已停止导入");
  return outputDir;
}
