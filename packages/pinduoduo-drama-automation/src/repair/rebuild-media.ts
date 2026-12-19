import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
  ensureVideoMinimumDimensions,
  readVideoStreamMetadata,
  releaseLocalMaterial,
  resolveFfmpegExecutablePath,
  safeEpisodeFileBaseName,
} from "@dramabridge/media-assets";
import { assertPinduoduoDramaTitle } from "../app/create-drama-result.js";
import {
  downloadPinduoduoFullDrama,
  preparePinduoduoDramaCover,
} from "../app/approved-shortplay-cycle.js";
import type { PinduoduoDramaRuntimeOptions } from "../shared/types.js";
import {
  acceptedVideo,
  digest,
  episodeFileName,
  renderSegments,
  verifyEditStreams,
} from "./episode-media.js";
import { episodeNumber } from "./episode-number.js";
import type { Entry } from "./episode-journal.js";
import type { RebuildState } from "./rebuild-log.js";
import { prepareOriginalCover } from "./rebuild-cover.js";

export type RebuildResources = PinduoduoDramaRuntimeOptions & {
  resolveFullDrama?: (title: string) => Promise<{ shareText: string }>;
  downloadedOriginal?: (title: string, shareText: string) => string | undefined;
};

export type RebuildFile = { file: string; sha: string; declaration: number; edited?: boolean };
export type StagedDrama = { folder: string; cover: string; files: RebuildFile[]; manifest: string };
const exec = promisify(execFile);
const video = /\.(mp4|mov|m4v|wmv|avi)$/i;

// Only accept an explicit episode marker or an unambiguous number in the
// download directory. Never sort files and use the array index as an episode.
export async function fullDramaFiles(
  dir: string,
  title: string,
  count: number,
  requested?: number[],
) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 100000) throw Error("原剧计划集数无效");
  const positions = new Map<number, string>();
  const names = [
    ...new Set([
      title,
      safeEpisodeFileBaseName(title),
      episodeFileName(title, 1).replace(/ - 第1集\.mp4$/, ""),
    ]),
  ];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (!video.test(item.name)) continue;
    const stem = basename(item.name, extname(item.name)).normalize("NFKC").trim();
    const number =
      names.map((name) => episodeNumber(name, stem)).find((n) => n !== undefined) ??
      (/^(?:第|ep\.?|episode|e)?\s*\d{1,6}\s*[集话回期]?$/i.test(stem)
        ? Number(stem.match(/\d+/)?.[0])
        : undefined);
    if (!item.isFile() || !number || number > count)
      throw Error("全集素材无法确认集号或超出计划集数，请核对文件名 " + item.name);
    if (positions.has(number)) throw Error("全集素材第 " + number + " 集有重号，已停止重建");
    const file = join(dir, item.name);
    if (!(await lstat(file)).size) throw Error("全集素材第 " + number + " 集文件为空");
    positions.set(number, file);
  }
  const files: string[] = [],
    missing: number[] = [];
  for (const position of requested ?? Array.from({ length: count }, (_, i) => i + 1)) {
    const file = positions.get(position);
    if (file) files.push(file);
    else missing.push(position);
  }
  if (missing.length)
    throw Error("网盘全集缺第 " + missing.slice(0, 20).join("、") + " 集，已停止重建");
  return files;
}

function fileName(title: string, n: number, src: string) {
  return episodeFileName(title, n).replace(/\.mp4$/i, extname(src).toLowerCase());
}

export async function verifyRebuildFile(item: RebuildFile) {
  if (!(await lstat(item.file)).isFile() || (await digest(item.file)) !== item.sha)
    throw Error("重建素材变更，请核对 " + basename(item.file));
}

async function checkedStage(root: string, title: string, edits: Map<number, Entry>, count: number) {
  const cover = join(root, "cover-3x4.jpg");
  if (!(await lstat(cover)).isFile() || !(await lstat(cover)).size) throw Error("重建封面缺失");
  const raw = await fullDramaFiles(root, title, count);
  const files: RebuildFile[] = [];
  const fingerprint = createHash("sha256").update(await digest(cover));
  for (const [i, file] of raw.entries()) {
    const edit = edits.get(i + 1);
    const sha = await digest(file);
    if (basename(file) !== fileName(title, i + 1, file) || (edit && sha !== edit.sha))
      throw Error("重建目录第 " + (i + 1) + " 集与验收版本不一致");
    const declaration = edit?.declaration ?? 1;
    files.push({ file, sha, declaration, edited: !!edit });
    fingerprint.update(JSON.stringify([basename(file), sha, declaration]));
  }
  return { folder: basename(root), cover, files, manifest: fingerprint.digest("hex") };
}

export async function restoreStagedDrama(
  dir: string,
  state: RebuildState,
  edits: Map<number, Entry>,
) {
  if (!state.folder || !state.manifest) throw Error("缺少重建素材记录，请核对原剧状态");
  const root = join(dir, "rebuild", state.folder);
  if (!(await lstat(root)).isDirectory()) throw Error("请核对重建目录");
  const stage = await checkedStage(root, state.title, edits, state.count);
  if (stage.manifest !== state.manifest) throw Error("全集视频或封面与原重建批次不一致，禁止续传");
  return stage;
}

export async function stageFullDrama(
  options: RebuildResources,
  dir: string,
  title: string,
  count: number,
  edits: Map<number, Entry>,
  onDownloaded: () => Promise<void>,
  topicCover?: string | null,
): Promise<StagedDrama> {
  assertPinduoduoDramaTitle(title);
  if (!title.trim() || /[/\\\p{Cc}]|^[a-z]:/iu.test(title) || title === "." || title === "..")
    throw Error("剧名不能安全定位网盘下载目录");
  if (!options.resolveFullDrama) throw Error("未配置全集来源表，原剧已保留");
  if (!edits.size) throw Error("没有验收成片，禁止重建");
  const accepted = new Map<number, string>();
  for (const [position, ep] of edits) {
    if (
      !ep.sha ||
      !ep.declaration ||
      position > count ||
      position !== ep.position ||
      ep.title !== title
    )
      throw Error("第 " + position + " 集缺少验收信息或内容声明");
    accepted.set(position, await acceptedVideo(join(dir, ep.feedId), title, position, ep.sha));
  }
  const { shareText } = await options.resolveFullDrama(title);
  if (!shareText?.trim()) throw Error("来源表缺少全集百度网盘链接，原剧已保留");
  const parent = join(dir, "rebuild");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "full-"));
  const hasCover = await prepareOriginalCover(root, topicCover, options.signal);
  const resource = await downloadPinduoduoFullDrama(options, title, count, shareText, hasCover);
  try {
    if (!resource?.localPath) throw Error("网盘未返回全集目录，原剧已保留");
    await onDownloaded();
    const originals = await fullDramaFiles(resource.localPath, title, count);
    if (!hasCover)
      await preparePinduoduoDramaCover(resource.localPath, title, join(root, "cover-3x4.jpg"));
    for (const [i, original] of originals.entries()) {
      options.signal?.throwIfAborted();
      const position = i + 1;
      const edit = accepted.get(position);
      let target = join(root, fileName(title, position, edit ?? original));
      try {
        // Fix only untouched masters, before the irreversible delete. An
        // accepted edit must retain its exact reviewed bytes throughout.
        if (edit) {
          await copyFile(edit, target, constants.COPYFILE_EXCL);
        } else {
          const meta = await readVideoStreamMetadata(original, options.signal);
          if (meta.durationSeconds <= 30 || Math.max(meta.width, meta.height) < 1920) {
            target = join(root, episodeFileName(title, position));
            await renderSegments(original, target, "all", options.signal);
          } else if (Math.min(meta.width, meta.height) < 1080 || meta.videoBitrateKbps < 6000) {
            target = join(root, episodeFileName(title, position));
            await ensureVideoMinimumDimensions({
              inputFile: original,
              outputFile: target,
              minimumWidth: 1080,
              minimumHeight: 1080,
              minimumVideoBitrateKbps: 6000,
              minimumDurationSeconds: 30,
              signal: options.signal,
            });
          } else {
            await copyFile(original, target, constants.COPYFILE_EXCL);
          }
        }
        await verifyEditStreams(target, options.signal);
      } catch (error) {
        options.signal?.throwIfAborted();
        const reason = error instanceof Error ? error.message : String(error);
        throw Error("全集第 " + position + " 集规格检查失败，原剧已保留。" + reason, {
          cause: error,
        });
      }
      // Fast demux all packets, including the tail. Reading a valid header
      // alone is insufficient for a truncated cloud download.
      try {
        const { stderr } = await exec(
          resolveFfmpegExecutablePath(),
          [
            "-nostdin",
            "-v",
            "error",
            "-xerror",
            "-i",
            target,
            "-map",
            "0:v:0",
            "-map",
            "0:a:0",
            "-c",
            "copy",
            "-f",
            "null",
            "-",
          ],
          { windowsHide: true, signal: options.signal, timeout: 180000 },
        );
        if (stderr.trim()) throw Error("文件损坏");
      } catch {
        options.signal?.throwIfAborted();
        throw Error("全集第 " + position + " 集数据不完整或无法读取，原剧已保留");
      }
    }
    return await checkedStage(root, title, edits, count);
  } finally {
    // Keep the private, verified copy and all edits. Release only the shared
    // downloader's active-use reference, never issue a cloud or local deletion.
    releaseLocalMaterial(resource);
  }
}
