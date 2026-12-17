import { constants } from "node:fs";
import { copyFile, link, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { safeFileName } from "@dramabridge/file-utils";

const processFolder = "过程文件";
export const repairLibrary = "改剧资产";

function component(value: string, fallback: string) {
  const safe = safeFileName(value, { fallback, replacement: "-", maxLength: 60 }).replace(/[. ]+$/u, "");
  return safe && !/^\.{1,2}$/.test(safe) ? safe : fallback;
}

export async function allocateRepairAssets(root: string, fields: Record<string, string>) {
  const key = fields["视频ID"];
  if (!key) throw new Error("缺少视频编号");
  const drama = component(fields["剧名"] || fields["视频标题"] || "", "未命名剧集");
  const episode = fields["第几集"] && fields["第几集"] !== "未知"
    ? "第" + component(fields["第几集"], "未知") + "集" : "集数待确认";
  const parent = path.join(root, repairLibrary, drama, episode);
  await mkdir(parent, { recursive: true });
  for (let n = 1; ; n++) {
    const version = path.join(parent, "第" + String(n).padStart(2, "0") + "次分析");
    try { await mkdir(version); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") continue; throw error; }
    const work = path.join(version, processFolder);
    await mkdir(work);
    await writeFile(path.join(work, "视频编号.txt"), key, "utf8");
    return work;
  }
}

export function assetVersion(run: string) {
  if (path.basename(run) === processFolder) return path.dirname(run);
  const work = path.dirname(run);
  return path.basename(work) === processFolder ? path.dirname(work) : undefined;
}

// Keep large MP4s shared on the same volume. Never overwrite a previous edit.
async function expose(source: string, target: string) {
  try { await link(source, target); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      const [a, b] = await Promise.all([stat(source, { bigint: true }), stat(target, { bigint: true })]);
      if (a.ino && a.ino === b.ino && a.dev === b.dev) return;
    }
    if (!["EPERM", "EXDEV", "ENOSYS", "ENOTSUP"].includes(code || "")) throw error;
    await copyFile(source, target, constants.COPYFILE_EXCL);
  }
}

export async function publishRepairAnalysis(run: string) {
  const version = assetVersion(run);
  if (!version) return;
  const episode = path.dirname(version);
  const title = path.basename(path.dirname(episode)) + "-" + path.basename(episode);
  for (const [file, label] of [["source.mp4","原片.mp4"],["report.md","分析报告.md"],["执行日志.txt","执行日志.txt"]] as const) {
    const source = path.join(run, file);
    try { await stat(source); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    await expose(source, path.join(version, title + "-" + label));
  }
}

export async function publishRepairEdit(run: string, output: string) {
  const version = assetVersion(run);
  if (!version) return output;
  const episode = path.dirname(version);
  const stem = path.basename(path.dirname(episode)) + "-" + path.basename(episode) + "-修改版";
  for (let n = 1; ; n++) {
    const file = path.join(version, stem + (n > 1 ? "-" + n : "") + ".mp4");
    try { await expose(output, file); return file; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
}

export async function checkedRepairRun(outputRoot: string, key: string, raw: string) {
  const run = await realpath(raw);
  // Stored reports contain absolute paths. Validate legacy entries against the original library.
  if (path.basename(outputRoot) === "script-ai" && path.basename(path.dirname(outputRoot)) === "output") {
    const legacy = path.resolve(outputRoot, "../..", "script-ai-output");
    const relative = path.relative(legacy, run);
    if (!relative.startsWith("..") && !path.isAbsolute(relative)) outputRoot = legacy;
  }
  if (path.basename(run) !== processFolder && !/^video-review-[a-f0-9-]{36}$/.test(path.basename(run))) throw new Error("分析目录名称无效");
  const version = assetVersion(run);
  if (version) {
    const library = await realpath(path.join(outputRoot, repairLibrary));
    if (path.dirname(path.dirname(path.dirname(version))) === library &&
        await readFile(path.join(version, processFolder, "视频编号.txt"), "utf8") === key) return run;
  } else if (path.dirname(run) === await realpath(path.join(outputRoot, "改剧分析", key))) return run;
  throw new Error("分析目录不属于此集");
}
