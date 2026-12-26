import { extractBaiduShareArchive } from "./extract-share-archive.js";
import { LocalArchiveRequired, submitArchive, type ArchiveSource } from "./local-archive.js";
import { isMaterialImageName } from "@dramabridge/file-utils";
import { createHash } from "node:crypto";
import { normalizeBaiduMd5 } from "../domain/file-checksum.js";
import { matchBaiduEpisodeIndex } from "./episode-index.js";
import { transferNormalizedEpisodeVideos } from "./transfer-normalized-videos.js";
import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { createBaiduDirectoryCache } from "./download-directory-cache.js";
import { createBaiduShareDirectoryReader } from "./share-directory-reader.js";
import { confirmSingleFileDownload } from "./download-task-confirmation.js";
import { Effect } from "effect";
import {
  ensureBaiduCdpPort,
  getTargets,
  waitForTarget,
  withPage,
} from "../infrastructure/cdp.js";
import {
  DEFAULT_BAIDU_NETDISK_DOWNLOAD_DIR,
  DEFAULT_BAIDU_NETDISK_SHARE_NAME,
  DOWNLOAD_SETTING_MAX_ATTEMPTS,
  OWN_NETDISK_DIR_LIST_MAX_PAGES,
  OWN_NETDISK_DIR_LIST_PAGE_SIZE,
  REMOTE_DIR_ENTRY_SAMPLE_LIMIT,
  REMOTE_VIDEO_SCAN_MAX_DEPTH,
  REMOTE_VIDEO_SCAN_MAX_DIRS,
  SHARE_LIST_MAX_PAGES,
} from "../domain/constants.js";
import { log, logRemoteVideoScanDetails, warn } from "../infrastructure/logging.js";
import {
  RemoteMaterialValidationError,
  ShareNavigationError,
  classifyBaiduNetdiskAutomationError,
  errorMessage,
  type BaiduNetdiskAutomationError,
} from "../domain/errors.js";
import { runPromisePreservingFailure } from "../runtime/effect-runtime.js";
import { parseBaiduNetdiskShareText, readShareInfo, sanitizeWindowsName } from "../domain/share-text.js";
import type {
  BaiduNetdiskDownloadTaskStatus,
  BaiduNetdiskRemoteOwnershipListing,
  BaiduNetdiskRemotePosterListing,
  BaiduNetdiskRemoteAiProductionProofListing,
  BaiduNetdiskRemoteMetadataListing,
  BaiduNetdiskRemoteVideoListing,
  BaiduNetdiskShareDownloadOptions,
  BaiduNetdiskShareDownloadResult,
  CdpTarget,
  Rect,
  ShareInfo,
} from "../domain/types.js";
import { sleep } from "../infrastructure/utils.js";
import { assertBaiduNativeDownloaderReady, nativeCoreTargets } from "../infrastructure/native-downloader.js";
import { openDedicatedBaiduShareWindow } from "../infrastructure/share-window.js";
import { partitionLocalEpisodes, selectIncompleteEpisodeDownloads } from "./download-episode-cache.js";
import { decodeNativeDownloadTasks } from "../infrastructure/native-download-status.js";
import { getNativeDownloadTask } from "../infrastructure/native-task-read.js";
import { confirmNativeTasksDeleted, invokeNativeTaskControl, selectNativeTasksForControl } from "../infrastructure/native-task-control.js";
import { runNativeTaskOperationExclusive } from "../infrastructure/native-task-lane.js";
import { baiduNativeTaskSnapshotExpression } from "../infrastructure/native-task-snapshot.js";
import { serializeBaiduPageRequest } from "../infrastructure/page-request.js";

export { DEFAULT_BAIDU_NETDISK_DOWNLOAD_DIR } from "../domain/constants.js";
export { parseBaiduNetdiskShareText } from "../domain/share-text.js";
export {
  configureBaiduNetdiskAutomationLogging,
  flushBaiduNetdiskAutomationLogs,
} from "../infrastructure/logging.js";
export * from "../domain/errors.js";
export type {
  BaiduNetdiskDownloadTaskStatus,
  BaiduNetdiskRemoteEpisodeFile,
  BaiduNetdiskRemoteOwnershipFile,
  BaiduNetdiskRemoteOwnershipListing,
  BaiduNetdiskRemoteMetadataListing,
  BaiduNetdiskRemotePosterListing,
  BaiduNetdiskRemoteVideoListing,
  BaiduNetdiskShareDownloadOptions,
  BaiduNetdiskShareDownloadResult,
  BaiduNetdiskShareInfo,
  BaiduNetdiskTemporaryTransfer,
} from "../domain/types.js";

export type RemoteVideoDirectoryCandidateScore = {
  validEpisodeSequence: boolean;
  materialDirectory: boolean;
  subtitlePreference: number;
  preferredEpisodeDirectory: boolean;
  uniqueEpisodeCount: number;
  recognizedVideoCount: number;
  mp4Count: number;
  depth: number;
  path: string;
};

export type RemoteEpisodeAliasCandidate = {
  index: number;
  name: string;
  path: string;
  fsId?: number | string;
  size?: number;
  contentHash?: string;
};

export type RemoteEpisodeSelectionCandidate = Omit<RemoteEpisodeAliasCandidate, "index"> & {
  index?: number;
};

export type RemoteEpisodeSelection = {
  path: string;
  index: number;
};

type BaiduNetdiskSyncItem = {
  isdir?: number | boolean;
  is_dir?: number | boolean;
};

export function planBaiduNetdiskSyncItem(
  source: BaiduNetdiskSyncItem,
  target?: BaiduNetdiskSyncItem,
) {
  const sourceIsDirectory = Number(source?.isdir ?? source?.is_dir ?? 0) === 1;
  const targetIsDirectory = Number(target?.isdir ?? target?.is_dir ?? 0) === 1;
  if (!sourceIsDirectory) return target ? "reuse-or-conflict" : "transfer-file";
  if (target && !targetIsDirectory) return "conflict";
  return target ? "recurse-existing-directory" : "transfer-directory-with-recursive-fallback";
}

export function shouldDownloadMixedPosterAsFile(options: {
  videoRootFullyDownloaded: boolean;
  posterRoot: string;
  videoRoot: string;
  remoteVideoCount: number;
}) {
  return !options.videoRootFullyDownloaded
    && options.remoteVideoCount > 0
    && normalizeBaiduAssetPath(options.posterRoot) === normalizeBaiduAssetPath(options.videoRoot);
}

/** Serialized into the client page: do not depend on module-scope helpers. */
export function selectBaiduPosterCandidates(options: {
  imageNames: string[];
  directoryName: string;
  relativeDirectoryPath?: string;
  isResourceRoot: boolean;
  excludedScope: boolean;
  resourceNames?: string[];
  allowUnlabelledCandidates?: boolean;
  allowNamedInExcludedScope?: boolean;
  allowGeneratedInExcludedScope?: boolean;
}) {
  const pattern = /封面|海报|漫剧封(?:[-_\s（(]|$)|(?:^|[^a-z])(?:cover|poster)(?:[^a-z]|$)/i;
  // A proof directory can contain finished posters. An explicit filename is
  // stronger evidence than its parent, but a screenshot of a poster is not one.
  const proofPattern = /截图|截屏|证明|制作记录|生成记录|创作记录|制作过程|生成过程|创作过程|screenshot|screen[ _-]?shot|proof/iu;
  const imageNames = options.imageNames.filter(name => !proofPattern.test(name));
  const ratioName = /^(?:(?:横[版板]|竖[版板])?(?:封面|海报)?[-_\s]*)?(?:3\s*[:：∶x×比]\s*4|4\s*[:：∶x×比]\s*3|9\s*[:：∶x×比]\s*16|16\s*[:：∶x×比]\s*9|2\s*[:：∶x×比]\s*3|3\s*[:：∶x×比]\s*2|7\s*[:：∶x×比]\s*10|10\s*[:：∶x×比]\s*7)\s*\.[^.]+$/iu;
  const titledRatio = /(?:^|[^\d])(?:3\s*[:：∶x×比]\s*4|4\s*[:：∶x×比]\s*3|9\s*[:：∶x×比]\s*16|16\s*[:：∶x×比]\s*9|2\s*[:：∶x×比]\s*3|3\s*[:：∶x×比]\s*2|7\s*[:：∶x×比]\s*10|10\s*[:：∶x×比]\s*7)\s*\.[^.]+$/iu;
  const named = imageNames.filter(name => pattern.test(name) || ratioName.test(name)
    || pattern.test(options.directoryName) && titledRatio.test(name));
  if (named.length && (!options.excludedScope || options.allowNamedInExcludedScope))
    return { kind: "named", names: named };
  const titleParts = String(options.relativeDirectoryPath || options.directoryName).split(/[\\/]+/);
  const roleScope = titleParts.some(part => /角色头像|人物图片|人物形象|主形象|演员头像|avatar|^(?:角色|人物|演员)(?:素材|设定|信息)?$/iu.test(part));
  const proofOnlyScope = titleParts.some(part => proofPattern.test(part) && !pattern.test(part));
  const titleAllowed = !roleScope && !proofOnlyScope && (!options.excludedScope || options.allowNamedInExcludedScope
    && titleParts.some(part => /工程/iu.test(part) || pattern.test(part)));
  if (titleAllowed && options.resourceNames?.length) {
    const normalizedTitles = options.resourceNames.map(title => title.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase());
    const titled = imageNames.filter(name => {
      const stem = name.replace(/\.[^.]+$/, "");
      const variant = stem.replace(/(?:[-_—–]|[（(])\s*\d{1,2}[）)]?\s*$/u, "");
      const normalizedVariants = [stem, variant].map(value => value.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase());
      return normalizedTitles.some(title => title.length >= 2 && normalizedVariants.includes(title));
    });
    if (titled.length) return { kind: "title", names: titled };
  }
  if (options.excludedScope) {
    if (options.allowNamedInExcludedScope && pattern.test(options.directoryName)) {
      const mixedProofLabel = /工程|权属|资质|版权|截图|截屏|证明|制作记录|生成记录|创作记录|制作过程|生成过程|创作过程/iu.test(options.directoryName);
      return mixedProofLabel
        ? { kind: "content", names: imageNames }
        : { kind: "directory", names: imageNames };
    }
    // Some shares mix a generated portrait cover with numbered ownership
    // screenshots. Only nominate a unique, explicitly generator-named image;
    // this is a filename candidate, not proof of the image's visual content.
    const generated = options.allowGeneratedInExcludedScope
      ? imageNames.filter(name => /^(?:ChatGPT[ _]+Image[ _]+\d{4}|Gemini_Generated_Image_|DALL[·.]?E[ _-]+\d{4})/iu.test(name))
      : [];
    if (options.allowUnlabelledCandidates && options.allowNamedInExcludedScope && !roleScope && !generated.length && imageNames.length)
      return { kind: "unlabelled", names: imageNames };
    return generated.length === 1
      ? { kind: "generated", names: generated }
      : { kind: "none", names: [] as string[] };
  }
  const directoryParts = String(options.relativeDirectoryPath || options.directoryName).split(/[\\/]+/);
  // A cover folder may contain another level such as 海报/原始图片. Do not
  // extend this fallback to character portraits nested below the cover folder.
  const characterScope = directoryParts.some(part => /角色头像|人物形象|主形象|演员头像|avatar/iu.test(part));
  if (pattern.test(options.directoryName) || !characterScope && directoryParts.some(part => pattern.test(part)))
    return { kind: "directory", names: imageNames };
  // Root images may mix hash-named editor screenshots and a real cover. Keep
  // candidates for local dimension validation; never guess from a hash/name.
  if (options.isResourceRoot && imageNames.length > 0)
    return { kind: "root", names: imageNames.length === 1 && /角色|头像|avatar/iu.test(imageNames[0]) ? [] : imageNames };
  if (options.allowUnlabelledCandidates && !roleScope && !proofOnlyScope && imageNames.length)
    return { kind: "unlabelled", names: imageNames };
  return { kind: "none", names: [] as string[] };
}

export function areBaiduNetdiskFilesStrictlyIdentical(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
) {
  if (
    Number(source.isdir ?? source.is_dir ?? 0) === 1
    || Number(target.isdir ?? target.is_dir ?? 0) === 1
  ) return false;

  const sourceFsIdValue = source.fs_id ?? source.fsid ?? source.id;
  const targetFsIdValue = target.fs_id ?? target.fsid ?? target.id;
  const sourceFsId = typeof sourceFsIdValue === "string" || typeof sourceFsIdValue === "number"
    ? String(sourceFsIdValue)
    : "";
  const targetFsId = typeof targetFsIdValue === "string" || typeof targetFsIdValue === "number"
    ? String(targetFsIdValue)
    : "";
  if (sourceFsId && targetFsId && sourceFsId === targetFsId) return true;

  const sourceMd5Value = source.md5 ?? source.server_md5;
  const targetMd5Value = target.md5 ?? target.server_md5;
  const sourceMd5 = typeof sourceMd5Value === "string" ? sourceMd5Value.trim().toLowerCase() : "";
  const targetMd5 = typeof targetMd5Value === "string" ? targetMd5Value.trim().toLowerCase() : "";
  const sourceSize = Number(source.size ?? 0);
  const targetSize = Number(target.size ?? 0);
  return Boolean(
    sourceMd5
      && targetMd5
      && sourceMd5 === targetMd5
      && sourceSize > 0
      && sourceSize === targetSize,
  );
}

export function shouldDownloadBaiduOwnershipDirectories(options: {
  downloadAssetMaterials: boolean;
  requiredOwnershipImages: number;
  requiredOwnershipFiles: number;
  requireAllDiscoveredAssets: boolean;
}) {
  return options.downloadAssetMaterials && (
    options.requiredOwnershipImages > 0
    || options.requiredOwnershipFiles > 0
    || options.requireAllDiscoveredAssets
  );
}

export function normalizeBaiduAssetPath(value: string) {
  return `/${String(value || "").split("/").filter(Boolean).join("/")}`;
}

export function isBaiduAssetRootCovered(
  submittedRoots: Iterable<string>,
  candidate: string,
) {
  const normalizedCandidate = normalizeBaiduAssetPath(candidate);
  for (const submittedRoot of submittedRoots) {
    const normalizedRoot = normalizeBaiduAssetPath(submittedRoot);
    if (
      normalizedCandidate === normalizedRoot
      || normalizedCandidate.startsWith(`${normalizedRoot}/`)
    ) return true;
  }
  return false;
}

export function resolveBaiduAssetDownloadRoot(downloadDir: string, resourceRootName: string) {
  return (/^(?:[a-z]:[\\/]|\\\\)/i.test(downloadDir) ? path.win32 : path).join(downloadDir, resourceRootName);
}

export function resolveBaiduMetadataDownloadRoot(localRoot: string, remoteRoot: string, remoteFile: string) {
  const relative = path.posix.relative(normalizeBaiduAssetPath(remoteRoot), path.posix.dirname(normalizeBaiduAssetPath(remoteFile)));
  if (relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative)) {
    throw new Error(`剧情资料不在剧目目录内：${remoteFile}`);
  }
  const flavor = /^(?:[a-z]:[\\/]|\\\\)/i.test(localRoot) ? path.win32 : path;
  return flavor.join(localRoot, ...relative.split("/").filter(Boolean).map(segment => sanitizeBaiduPageFileName(segment)));
}

export function matchBaiduLeadingEpisodeIndex(fileName: string) {
  const stem = String(fileName || "").replace(/\.[^.]+$/, "").trim();
  const match = stem.match(/^(\d{1,4})\s*[·•・、，,。．._—–-]\s*\S/u);
  if (!match) return undefined;
  const index = Number(match[1]);
  return Number.isInteger(index) && index > 0 ? index : undefined;
}

export function collapseIdenticalRemoteEpisodeAliases<
  T extends RemoteEpisodeAliasCandidate,
>(files: T[]) {
  const retained: T[] = [];
  const ignored: Array<{ kept: T; duplicate: T }> = [];
  const groups = new Map<number, T[]>();

  for (const file of files) {
    const group = groups.get(file.index) ?? [];
    group.push(file);
    groups.set(file.index, group);
  }

  for (const group of groups.values()) {
    const ordered = [...group].sort((left, right) => {
      const leftName = String(left.name || "");
      const rightName = String(right.name || "");
      const leftPreference = /第\s*\d+\s*集/i.test(leftName)
        ? 2
        : /(?:^|[^a-z])(?:ep|episode|e)[\s._-]*\d+/i.test(leftName) ? 1 : 0;
      const rightPreference = /第\s*\d+\s*集/i.test(rightName)
        ? 2
        : /(?:^|[^a-z])(?:ep|episode|e)[\s._-]*\d+/i.test(rightName) ? 1 : 0;
      return rightPreference - leftPreference || left.path.localeCompare(right.path);
    });
    const keptBySignature = new Map<string, T>();

    for (const file of ordered) {
      const size = Number(file.size);
      if (!Number.isFinite(size) || size <= 0) {
        retained.push(file);
        continue;
      }

      const contentHash = String(file.contentHash || "").trim().toLowerCase();
      const signature = `${size}:${contentHash || "size-only"}`;
      const kept = keptBySignature.get(signature);
      if (kept) ignored.push({ kept, duplicate: file });
      else {
        keptBySignature.set(signature, file);
        retained.push(file);
      }
    }
  }

  return {
    files: retained.sort(
      (left, right) => left.index - right.index || left.path.localeCompare(right.path),
    ),
    ignored,
  };
}

/** Also serialized into the page to rank complete versions before downloading. */
export function findDuplicateBaiduEpisodeContent(
  files: readonly { index: number; size?: number; contentHash?: string }[],
  normalizeChecksum: typeof normalizeBaiduMd5,
): number[][] {
  const groups = new Map<string, Set<number>>();
  for (const file of files) {
    if (!Number.isSafeInteger(file.index) || file.index <= 0 || !file.size || !Number.isSafeInteger(file.size) || file.size < 1) continue;
    const checksum = normalizeChecksum(file.contentHash);
    if (!checksum || /^0+$/.test(checksum)) continue;
    const key = file.size + ":" + checksum;
    const indexes = groups.get(key) ?? new Set<number>();
    indexes.add(file.index);
    groups.set(key, indexes);
  }
  return [...groups.values()].filter(indexes => indexes.size > 1)
    .map(indexes => [...indexes].sort((left, right) => left - right));
}

export function assertDistinctBaiduEpisodeContent(files: BaiduNetdiskRemoteVideoListing["files"]) {
  const duplicates = findDuplicateBaiduEpisodeContent(files, normalizeBaiduMd5);
  if (!duplicates.length) return;
  const groups = duplicates.map(indexes => "第" + indexes.join("、") + "集").join("；");
  throw new RemoteMaterialValidationError({
    material: "episode",
    expected: files.length,
    actual: files.length - duplicates.reduce((sum, indexes) => sum + indexes.length - 1, 0),
    message: `[remote-episode-content-duplicate] 网盘正片素材重复：${groups}的视频大小和文件摘要相同。请核对并替换对应集号的视频后重试。`,
  });
}

export function validateRemoteEpisodePathSelection(
  candidates: RemoteEpisodeSelectionCandidate[],
  selections: RemoteEpisodeSelection[],
  expectedEpisodeCount?: number,
) {
  const candidatesByPath = new Map(candidates.map((file) => [file.path, file]));
  const uniquePaths = new Set(selections.map(({ path: filePath }) => filePath));
  if (uniquePaths.size !== selections.length) return undefined;
  const selected = selections.map(({ path: filePath, index }) => {
    const candidate = candidatesByPath.get(filePath);
    if (!candidate || !Number.isInteger(index) || index <= 0) return undefined;
    return { ...candidate, index } as RemoteEpisodeAliasCandidate;
  });
  if (selected.some((file) => !file)) return undefined;

  const files = (selected as RemoteEpisodeAliasCandidate[]).sort(
    (left, right) => left.index - right.index || left.path.localeCompare(right.path),
  );
  const indexes = files.map((file) => file.index);
  const uniqueIndexes = [...new Set(indexes)];
  if (uniqueIndexes.length !== indexes.length) return undefined;
  const configuredCount = Number(expectedEpisodeCount);
  const episodeCount = Number.isInteger(configuredCount) && configuredCount > 0
    ? configuredCount
    : indexes[indexes.length - 1] ?? 0;
  if (episodeCount <= 0 || files.length !== episodeCount) return undefined;
  if (!indexes.every((index, position) => index === position + 1)) return undefined;
  if (findDuplicateBaiduEpisodeContent(files, normalizeBaiduMd5).length) return undefined;
  return files;
}

export function baiduShareFailureText(text: string) {
  const pattern = /提取码错误|密码错误|分享不存在|链接不存在|分享已取消|分享已过期|分享(?:的)?文件(?:已经|已)(?:被删除|过期)|文件(?:已经|已)被删除/;
  // File names and help text are not error pages.
  return text.split(/\r?\n/).filter(line => !/\.(?:mp4|mov|txt|png|jpe?g|zip)(?:\s|$)/i.test(line))
    .map(line => line.match(pattern)?.[0] ?? "").find(Boolean) ?? "";
}

export function isSupportedEpisodeVideoFileName(fileName: string) {
  return /\.(?:mp4|mov)$/i.test(fileName);
}

export function baiduVideoSubtitleDirectoryPreference(value: string) {
  const pathSegments = String(value || "").split(/[\\/]+/).filter(Boolean);
  // The first segment is the drama's wrapper directory, so do not let a title such as
  // “无字天书” accidentally downgrade every video directory below it.
  const segments = (pathSegments.length > 1 ? pathSegments.slice(1) : pathSegments).reverse();
  for (const segment of segments) {
    const compactName = segment.replace(/\s+/g, "");
    if (/无字幕|无字(?:版)?|纯净版|clean(?:版|version)?/iu.test(compactName)) return -1;
    if (/有字幕|带字幕|含字幕|字幕版|中字(?:版)?|有字(?:版)?|硬字幕|烧录字幕/iu.test(compactName)) return 1;
  }
  return 0;
}

export function isBaiduNetdiskIncompleteProgressDirectoryName(name: string) {
  return /(?:^|[-_\s（(]|进度)\d{1,2}(?:\.\d+)?\s*[%％]/.test(String(name || "").trim());
}

export function isGenericBaiduNetdiskMaterialDirectoryName(name: string) {
  const compactName = String(name || "").replace(/\s+/g, "");
  const withoutOrderPrefix = compactName.replace(/^[（(]?\d{1,3}[）).、._-]*/, "");
  return /^(成片|成品|视频|正片|工程|工程文件|权属|权属文件|版权|剪映|剧创|即梦|AI生成记录|AI创作记录|AI生成过程|AI创作过程|海报|封面|AI制作证明)$/i
    .test(withoutOrderPrefix);
}

export function classifyBaiduNetdiskOwnershipProofName(name: string) {
  const compactName = String(name || "").replace(/\s+/g, "");
  const hasJianying = /剪映|jianying|capcut/iu.test(compactName);
  const hasJuchuang = /剧创|即梦|jimeng|dreamina/iu.test(compactName);
  if (hasJianying === hasJuchuang) return undefined;
  if (hasJianying) return "jianying" as const;
  if (hasJuchuang) return "juchuang" as const;
  return undefined;
}

export function isBaiduNetdiskOwnershipProofDirectoryName(name: string) {
  const compactName = String(name || "").replace(/\s+/g, "");
  return /工程|权属|资质|版权|剪映|剧创|即梦|jianying|capcut|jimeng|dreamina|AI生成记录|AI创作记录|AI生成过程|AI创作过程/iu
    .test(compactName);
}

/** Candidate only: consumers still verify screenshot content before use. */
export function isBaiduNamedScreenshotCandidate(name: string) {
  return /^(?:微信图片|截图|screenshot)/i.test(String(name).replace(/\s+/g, ""))
    && /\.(?:png|jpe?g)$/i.test(name);
}

export function isBaiduNetdiskScreenshotCandidateDirectory(
  entries: Array<{ name: string; isDirectory: boolean }>,
  depth: number,
  relativeDirectoryPath = "",
) {
  if (depth < 1 || entries.some((entry) => entry.isDirectory)) return false;
  if (String(relativeDirectoryPath || "")
    .split(/[\\/]+/)
    .some((segment) => /海报|封面|角色头像|人物形象|主形象|演员头像|poster|cover|avatar/iu.test(segment))) return false;
  const files = entries.map((entry) => entry.name);
  return files.filter((name) => /\.(?:png|jpe?g|bmp|webp)$/i.test(name)).length >= 2
    && !files.some((name) => /\.(?:mp4|mov)$/i.test(name));
}

export function isAutomationTemporaryTransferPath(value: string, nowMs = Date.now()) {
  const parts = String(value || "").split("/").filter(Boolean);
  if (parts.length !== 1) return false;
  const match = parts[0].match(/^.+__([a-zA-Z0-9]{1,10})__([a-z0-9]{8})$/);
  if (!match) return false;
  const createdAtMs = Number.parseInt(match[2], 36);
  const earliestAllowedMs = Date.UTC(2020, 0, 1);
  return Number.isFinite(createdAtMs)
    && createdAtMs >= earliestAllowedMs
    && createdAtMs <= nowMs + 24 * 60 * 60 * 1000;
}

/** The candidates are already ordered by material type, subtitle preference and quality. */
export function chooseCompleteEpisodeDirectories<T extends {
  path: string; episodeFiles: Array<{ index: number }>; materialDirectory: boolean; subtitlePreference: number;
}>(ranked: T[], expected: number, acceptFiles?: (files: T["episodeFiles"]) => boolean): T[] {
  if (!Number.isSafeInteger(expected) || expected <= 0) return [];
  const eligible = ranked.filter(dir => !dir.materialDirectory && dir.episodeFiles.length);
  const combinations = eligible.map(dir => [dir]);
  for (const parent of eligible) {
    const present = new Set(parent.episodeFiles.map(file => file.index));
    const children = eligible.filter(dir => {
      if (!dir.path.startsWith(parent.path + "/") || dir.episodeFiles.length !== 1) return false;
      const child = dir.path.slice(parent.path.length + 1).match(/^第\s*(\d+)\s*集$/u);
      const index = dir.episodeFiles[0].index;
      return child && Number(child[1]) === index && !present.has(index);
    });
    if (children.length) combinations.push([parent, ...children]);
  }
  for (const preference of [1, 0, -1]) {
    const parts = eligible.filter(dir => dir.subtitlePreference === preference);
    // Combine disjoint batches only when a directory explicitly describes its episode range.
    const declared = parts.filter(dir => {
      const range = dir.path.split("/").pop()?.match(/(\d+)\s*[-~至到－]\s*(\d+)\s*集?$/u);
      if (!range) return false;
      const indexes = dir.episodeFiles.map(file => file.index);
      return Math.min(...indexes) === Number(range[1]) && Math.max(...indexes) === Number(range[2]);
    });
    if (parts.length > 1 && declared.length >= parts.length - 1) combinations.push(parts);
  }
  for (const dirs of combinations) {
    const files = dirs.flatMap(dir => dir.episodeFiles);
    const indexes = files.map(file => file.index);
    if (indexes.length === expected && new Set(indexes).size === expected
      && indexes.every(index => Number.isInteger(index) && index >= 1 && index <= expected)
      && (!acceptFiles || acceptFiles(files))) return dirs;
  }
  return [];
}

export function compareRemoteVideoDirectoryCandidates(
  left: RemoteVideoDirectoryCandidateScore,
  right: RemoteVideoDirectoryCandidateScore,
) {
  // A full-length compilation can be labelled "有字幕" but contains no
  // numbered episodes. It must not displace an actual episode directory.
  if ((left.recognizedVideoCount > 0) !== (right.recognizedVideoCount > 0)) {
    return Number(right.recognizedVideoCount > 0) - Number(left.recognizedVideoCount > 0);
  }
  if (left.materialDirectory !== right.materialDirectory) {
    return Number(left.materialDirectory) - Number(right.materialDirectory);
  }
  if (left.subtitlePreference !== right.subtitlePreference) {
    return right.subtitlePreference - left.subtitlePreference;
  }
  if (left.uniqueEpisodeCount !== right.uniqueEpisodeCount) {
    return right.uniqueEpisodeCount - left.uniqueEpisodeCount;
  }
  if (left.recognizedVideoCount !== right.recognizedVideoCount) {
    return right.recognizedVideoCount - left.recognizedVideoCount;
  }
  if (left.mp4Count !== right.mp4Count) return right.mp4Count - left.mp4Count;
  if (left.validEpisodeSequence !== right.validEpisodeSequence) {
    return Number(right.validEpisodeSequence) - Number(left.validEpisodeSequence);
  }
  if (left.preferredEpisodeDirectory !== right.preferredEpisodeDirectory) {
    return Number(right.preferredEpisodeDirectory) - Number(left.preferredEpisodeDirectory);
  }
  if (left.depth !== right.depth) return left.depth - right.depth;
  return left.path.localeCompare(right.path);
}

function shareId(link: string) {
  const url = new URL(link);
  const id = url.pathname.split("/").pop() ?? "";
  return id.replace(/^1/, "");
}

function includesShareId(value: string, id: string) {
  try {
    const url = new URL(value);
    if (url.hostname !== "pan.baidu.com") return false;
    const actual = url.pathname.startsWith("/s/") ? url.pathname.split("/").pop()?.replace(/^1/, "") : url.searchParams.get("surl");
    return actual === id;
  } catch { return false; }
}

function isShareTarget(target: CdpTarget, id: string) {
  return includesShareId(target.url, id);
}

function isPanTarget(target: CdpTarget) {
  try { return new URL(target.url).hostname === "pan.baidu.com"; }
  catch { return false; }
}

export function isBaiduShareSurfaceUrl(value: string) {
  try {
    const url = new URL(value);
    return url.hostname === "pan.baidu.com"
      && (/^\/(?:s\/|share\/|disk\/main(?:\/|$))/.test(url.pathname));
  } catch { return false; }
}

function isChromeErrorUrl(url: string | undefined) {
  return Boolean(url?.startsWith("chrome-error://"));
}

function uniqueTargets(targets: CdpTarget[]) {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = target.id || target.webSocketDebuggerUrl || target.url;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function isSameBaiduCdpTarget(left: CdpTarget, right: CdpTarget) {
  return Boolean(
    (left.id && right.id && left.id === right.id)
      || (
        left.webSocketDebuggerUrl
        && right.webSocketDebuggerUrl
        && left.webSocketDebuggerUrl === right.webSocketDebuggerUrl
      ),
  );
}

export function selectTrackedBaiduShareTarget(
  targets: CdpTarget[],
  preferredTargets: CdpTarget[],
  expectedShareId?: string,
) {
  const compatible = targets.filter(target => {
    if (!isBaiduShareSurfaceUrl(target.url)) return false;
    if (!expectedShareId) return true;
    if (new URL(target.url).pathname.startsWith('/disk/')) return false;
    try {
      const url = new URL(target.url);
      const explicit = url.pathname.startsWith("/s/")
        ? url.pathname.split("/").pop()?.replace(/^1/, "")
        : url.searchParams.get("surl") ?? undefined;
      return !explicit || explicit === expectedShareId;
    } catch { return true; }
  });
  const exact = preferredTargets.map(preferred => compatible.find(target => target.webSocketDebuggerUrl
    && isSameBaiduCdpTarget(target, preferred))).find(Boolean);
  if (exact) return exact;

  // Baidu may replace the share webview after extraction and remove the share id
  // from the new route. Only fall back when the replacement is unambiguous.
  const panTargets = uniqueTargets(
    compatible.filter((target) => target.webSocketDebuggerUrl && isBaiduShareSurfaceUrl(target.url)),
  );
  return panTargets.length === 1 ? panTargets[0] : undefined;
}

function openShareCandidates(targets: CdpTarget[]) {
  return uniqueTargets(targets.filter(target => target.webSocketDebuggerUrl
    && isBaiduShareSurfaceUrl(target.url) && !target.url.includes("/disk/")));
}

type ShareTargetState = {
  url: string;
  title: string;
};

export type ShareReadyState = ShareTargetState & {
  documentId?: string;
  hasFileList?: boolean;
  text: string;
  readyState: string;
  htmlLength: number;
  needsCode: boolean;
  captcha: boolean;
  readyForList: boolean;
  failureText: string;
  hasShareMetadata: boolean;
};

/** Self-contained: also serialized into the share renderer. */
export function isBaiduShareListReady(state: {
  url: string; text: string; needsCode: boolean; captcha: boolean;
  failureText: string; hasShareMetadata: boolean; hasFileList?: boolean;
}) {
  if (state.needsCode || state.captcha || (state.failureText && !state.hasFileList) || !state.hasShareMetadata) return false;
  try {
    const url = new URL(state.url);
    return url.hostname === "pan.baidu.com"
      && (url.hash.includes("list") || state.text.includes("全部文件")
        || (url.pathname.startsWith("/s/") && state.hasFileList === true));
  } catch { return false; }
}

async function readTargetShareState(target: CdpTarget) {
  if (!target.webSocketDebuggerUrl) return undefined;

  try {
    return await withPage(target, (page) =>
      page.evaluate<ShareTargetState>(`({ url: location.href, title: document.title })`, 4000),
    );
  } catch {
    return undefined;
  }
}

function shareStateMatches(state: ShareTargetState | undefined, id: string) {
  if (!state) return false;
  return includesShareId(state.url, id);
}

function prioritizeTargets(targets: CdpTarget[], preferredTargets: CdpTarget[]) {
  const preferred = preferredTargets
    .map((preferredTarget) => targets.find((target) => target.id === preferredTarget.id))
    .filter((target): target is CdpTarget => Boolean(target?.webSocketDebuggerUrl));
  return uniqueTargets([...preferred, ...targets]);
}

function shareTargetPriority(target: CdpTarget) {
  const value = `${target.url}\n${target.title}`;
  if (value.includes("#list")) return 3;
  if (target.title && target.title !== target.url && !target.url.includes("share/init")) return 2;
  if (target.url.includes("share/init")) return 1;
  return 0;
}

async function findShareTarget(port: number, id: string, preferredTargets: CdpTarget[] = []) {
  const targets = await getTargets(port);
  const candidates = prioritizeTargets(targets, preferredTargets).sort(
    (left, right) => shareTargetPriority(right) - shareTargetPriority(left),
  );
  const target = candidates.find((item) => item.webSocketDebuggerUrl && isShareTarget(item, id));
  if (target) {
    const state = await readTargetShareState(target);
    if (!state) return target;
    if (!isChromeErrorUrl(state.url) && shareStateMatches(state, id)) {
      return {
        ...target,
        title: state.title || target.title,
        url: state.url || target.url,
      };
    }
  }

  for (const candidate of candidates) {
    if (!candidate.webSocketDebuggerUrl) continue;
    if (!isPanTarget(candidate) && !preferredTargets.some((target) => target.id === candidate.id))
      continue;

    const state = await readTargetShareState(candidate);
    if (shareStateMatches(state, id)) {
      return {
        ...candidate,
        title: state?.title || candidate.title,
        url: state?.url || candidate.url,
      };
    }
  }

  return undefined;
}

async function waitForShareTarget(
  port: number,
  id: string,
  timeoutMs = 20000,
  preferredTargets: CdpTarget[] = [],
) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const target = await findShareTarget(port, id, preferredTargets);
    if (target) return target;
    await sleep(500);
  }

  const targets = await getTargets(port).catch(() => []);
  const summary = targets
    .map((target) => `${target.type}:${compactText(target.title || target.url, 80)}`)
    .join(" | ");
  throw new Error(`没有找到目标页面。当前页面：${summary || "无"}`);
}

async function navigateToShareBestEffort(target: CdpTarget, share: ShareInfo) {
  await withPage(target, async page => {
    const state = await page.evaluate<{ url: string }>('({ url: location.href })', 3000).catch(() => undefined);
    if (state && !isBaiduShareSurfaceUrl(state.url) && !isChromeErrorUrl(state.url)) return;
    const result = await page.send<{ errorText?: string }>('Page.navigate', { url: share.link }, 8000);
    if (result.errorText && !result.errorText.includes('ERR_ABORTED')) throw new Error(result.errorText);
  }).catch(error => log(`分享页导航未直接完成，继续检查真实页面状态：${errorMessage(error)}`));
}

async function openSharePage(port: number, share: ShareInfo) {
  const id = shareId(share.link);
  const existing = await findShareTarget(port, id);
  if (existing) return existing;

  try {
    log("通过客户端独立窗口打开分享链接");
    return await openDedicatedBaiduShareWindow(port, share.link);
  } catch (error) {
    log(`独立分享页打开失败，尝试已有分享标签：${errorMessage(error)}`);
  }

  const targets = await getTargets(port);
  const reusableTargets = openShareCandidates(targets);

  if (reusableTargets.length <= 0) throw new Error("没有找到可导航的百度网盘分享页面；已保留客户端主页和 AI 助手页面");

  log("通过 CDP 打开分享链接");
  for (const reusable of reusableTargets) {
    await navigateToShareBestEffort(reusable, share);

    const navigated = await waitForShareTarget(port, id, 12000, [reusable]).catch(() => undefined);
    if (navigated) return navigated;
  }

  return waitForShareTarget(port, id, 25000, reusableTargets);
}

export function baiduShareCodeExpression(share: ShareInfo) {
  return `(async () => {
        const shareLink = ${JSON.stringify(share.link)};
        const pwd = ${JSON.stringify(share.pwd)};
        const expected = new URL(shareLink).pathname.split('/').pop().replace(/^1/, '');
        const current = new URL(location.href);
        const currentId = current.searchParams.get('surl') || (current.pathname.startsWith('/s/') ? current.pathname.split('/').pop().replace(/^1/, '') : '');
        if (currentId && currentId !== expected) return { pending: true, detail: '分享页已被其他导航替换' };
        const text = () => document.body?.innerText || '';
        const failureText = ${baiduShareFailureText.toString()};
        const terminal = failureText(text());
        // Page text can still belong to the preceding navigation. The readiness
        // poller confirms its identity and reopens once before classifying it.
        if (terminal) return { pending: true, detail: terminal };
        if (text().includes('请输入验证码')) throw new Error('分享页要求验证码，CDP 无法自动完成');
        let detail = '';
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
          const params = new URLSearchParams({surl: expected, t: String(Date.now()), channel: 'chunlei', web: '1', app_id: '250528', clienttype: '0'});
          const response = await fetch('/share/verify?' + params.toString(), {
            method: 'POST', credentials: 'include', signal: controller.signal,
            headers: {'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'},
            body: new URLSearchParams({pwd, vcode: '', vcode_str: ''}),
          });
          const data = await response.json();
          if (data.errno === 0) {
            const key = String(data.randsk || data.sekey || data.bdclnd || '');
            if (key) {
              try { localStorage.setItem(expected + '_bdclnd', key); } catch {}
              document.cookie = 'BDCLND=' + encodeURIComponent(key) + '; path=/';
            }
            location.assign(shareLink);
            return { submitted: true };
          }
          detail = String(data.errmsg || data.err_msg || data.show_msg || ('errno=' + data.errno));
          // Verification failures can be session/risk-control errors. Leave
          // terminal classification to the fresh-document readiness checks.
          const failure = failureText(detail);
          if (failure) return { pending: true, detail: '提取接口尚未确认：' + detail };
          if (/验证码/.test(detail)) throw new Error('分享页要求验证码，CDP 无法自动完成');
        } catch (error) {
          if (/分享链接不可用|验证码/.test(String(error?.message || error))) throw error;
          detail = String(error?.message || error);
        } finally { clearTimeout(timer); }
        // The interface can be unavailable on older clients. Fall back to the
        // real form, but leave transition/readiness verification to the poller.
        const input = document.querySelector('#accessCode');
        const button = document.querySelector('#submitBtn');
        if (!(input instanceof HTMLInputElement) || !(button instanceof HTMLElement)) return { pending: true, detail };
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(input, pwd); else input.value = pwd;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        button.scrollIntoView({block:'center', inline:'center'});
        const rect = button.getBoundingClientRect();
        return { detail, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
      })()`;
}

async function enterShareCode(target: CdpTarget, share: ShareInfo) {
  return withPage(target, async page => {
    const result = await page.evaluate<{
      submitted?: boolean; pending?: boolean; detail?: string; rect?: Rect;
    }>(
      baiduShareCodeExpression(share),
      12000,
    ).catch(error => {
      if (isNavigationDuringEvaluate(error)) return { submitted: true, rect: undefined, detail: undefined };
      throw error;
    });
    if (result.rect && result.rect.width > 0 && result.rect.height > 0) {
      await page.clickPoint(result.rect.x + result.rect.width / 2, result.rect.y + result.rect.height / 2);
    }
    if (result.detail) log(`分享提取尚未完成，继续检查页面：${compactText(result.detail)}`);
  });
}

function compactText(text: string, maxLength = 240) {
  return text.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function isNavigationDuringEvaluate(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("Execution context was destroyed") ||
    message.includes("Cannot find context") ||
    message.includes("Inspected target navigated") ||
    message.includes("Target closed") ||
    message.includes("CDP 页面已关闭")
  );
}

export function baiduShareReadyStateExpression() {
  return `
(() => {
  const text = document.body ? document.body.innerText : "";
  const failure = ${baiduShareFailureText.toString()};
  const getLocal = key => { try { return globalThis.locals?.get?.(key); } catch { return undefined; } };
  const input = document.querySelector("#accessCode");
  const fileList = getLocal('file_list') ?? globalThis.yunData?.file_list;
  const hasFileList = Array.isArray(fileList) && fileList.length > 0;
  const ready = ${isBaiduShareListReady.toString()};
  const state = {
    url: location.href,
    title: document.title,
    documentId: String(globalThis.performance?.timeOrigin || ''),
    hasFileList,
    text,
    readyState: document.readyState,
    htmlLength: document.documentElement ? document.documentElement.outerHTML.length : 0,
    needsCode: location.pathname.includes("/share/init") || Boolean(input && input.getClientRects().length && document.querySelector("#submitBtn")),
    captcha: text.includes("请输入验证码"),
    readyForList: false,
    failureText: hasFileList ? '' : failure(text),
    hasShareMetadata: Boolean(getLocal("shareid") || globalThis.yunData?.shareid || globalThis.yunData?.share_id),
  };
  state.readyForList = ready(state);
  return state;
})()
`;
}

async function readShareReadyState(target: CdpTarget) {
  if (!target.webSocketDebuggerUrl) return undefined;

  try {
    return await withPage(target, (page) =>
      page.evaluate<ShareReadyState>(
        baiduShareReadyStateExpression(),
        6000,
      ),
    );
  } catch (error) {
    if (isNavigationDuringEvaluate(error)) return undefined;
    throw error;
  }
}

function targetWithShareState(target: CdpTarget, state: ShareReadyState) {
  return {
    ...target,
    title: state.title || target.title,
    url: state.url || target.url,
  };
}

export type ShareReadyRuntime = {
  find: (tracked: CdpTarget[]) => Promise<CdpTarget | undefined>;
  read: (target: CdpTarget) => Promise<ShareReadyState | undefined>;
  extract: (target: CdpTarget, share: ShareInfo) => Promise<void>;
  reopen: () => Promise<CdpTarget>;
  reload: (target: CdpTarget) => Promise<unknown>;
  targets: () => Promise<CdpTarget[]>;
  probeHttpStatus?: () => Promise<number | undefined>;
  now: () => number;
  sleep: (milliseconds: number) => Promise<unknown>;
};

export async function waitForShareReadyTarget(
  port: number,
  share: ShareInfo,
  preferredTargets: CdpTarget[] = [],
  timeoutMs = 90_000,
  testRuntime?: ShareReadyRuntime,
) {
  const id = shareId(share.link);
  const runtime: ShareReadyRuntime = testRuntime ?? {
    find: async tracked => await findShareTarget(port, id, tracked)
      ?? selectTrackedBaiduShareTarget(await getTargets(port), tracked, id),
    read: readShareReadyState,
    extract: enterShareCode,
    reopen: () => openDedicatedBaiduShareWindow(port, share.link),
    reload: target => withPage(target, page => page.send('Page.reload', { ignoreCache: true }, 5000)),
    targets: () => getTargets(port), now: Date.now, sleep,
    probeHttpStatus: async () => {
      const url = new URL(share.link);
      if (url.origin !== "https://pan.baidu.com") return undefined;
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
      return response.status;
    },
  };
  const started = runtime.now();
  let lastProgress = started;
  let lastSignature = '';
  let lastState: ShareReadyState | undefined;
  let reopenAttempts = 0;
  let extractionAttempts = 0;
  let failureRechecked = false;
  let failureDocumentId: string | undefined;
  let navigationStarted = started;
  let failureObservation: { signature: string; time: number } | undefined;
  let lastReadError = '';
  const trackedTargets = [...preferredTargets];
  const extracts = new Map<string, { attempts: number; time: number }>();
  const reloaded = new Set<string>();
  const reopen = async (reason: string) => {
    if (reopenAttempts >= 2) return false;
    reopenAttempts++;
    log(`分享页加载未完成，重新打开独立分享页（${reopenAttempts}/2）：${reason}`);
    try {
      const target = await runtime.reopen();
      trackedTargets.unshift(target);
      extracts.delete(target.id);
      navigationStarted = runtime.now();
      lastProgress = runtime.now();
      return true;
    } catch (error) {
      log(`重新打开分享页暂未成功：${errorMessage(error)}`);
    }
    lastProgress = runtime.now();
    return false;
  };

  while (runtime.now() - started < timeoutMs) {
    const target = await runtime.find(trackedTargets).catch(() => undefined);
    if (!target) {
      if (runtime.now() - lastProgress >= 8000) await reopen('分享标签已关闭或被替换');
      await runtime.sleep(500);
      continue;
    }
    if (!trackedTargets.some(tracked => isSameBaiduCdpTarget(tracked, target))) trackedTargets.unshift(target);
    const state = await runtime.read(target).catch(error => {
      lastReadError = compactText(errorMessage(error), 300);
      return undefined;
    });
    if (!state) {
      // Reading the full DOM can fail in older clients while the extraction
      // route is already known. Try the normal bounded extraction flow rather
      // than reopening indefinitely with zero attempts. It checks captcha and
      // the current share identity again before issuing any verification call.
      const url = (() => { try { return new URL(target.url); } catch { return undefined; } })();
      const previous = extracts.get(target.id);
      if (url?.hostname === 'pan.baidu.com' && url.pathname === '/share/init'
        && url.searchParams.get('surl') === id && runtime.now() - lastProgress >= 2000
        && (!previous || runtime.now() - previous.time >= 5000) && (previous?.attempts ?? 0) < 2) {
        extracts.set(target.id, { attempts: (previous?.attempts ?? 0) + 1, time: runtime.now() });
        extractionAttempts++;
        log('分享页状态读取未完成，按已确认的提取页地址恢复提取', { targetId: target.id, error: lastReadError });
        await runtime.extract(target, share).catch(error => {
          if (!isNavigationDuringEvaluate(error)) throw error;
        });
        lastProgress = runtime.now();
      }
      if (runtime.now() - lastProgress >= 8000) await reopen('分享页面暂时无法读取');
      await runtime.sleep(500);
      continue;
    }
    lastState = state;
    const signature = [target.id, state.url, state.readyState, state.needsCode, state.hasShareMetadata].join('|');
    if (signature !== lastSignature) { lastSignature = signature; lastProgress = runtime.now(); }
    // A target ID can survive navigation to a different share. Never accept
    // another share's metadata, or mistake the user's own disk for this list.
    const matching = selectTrackedBaiduShareTarget([{ ...target, url: state.url }], [target], id);
    if (!matching) {
      // loadURL returns before a reused window commits the new document.
      if (runtime.now() - navigationStarted < 8000) { await runtime.sleep(500); continue; }
      await reopen('分享标签已跳转至另一条分享链接');
      await runtime.sleep(500);
      continue;
    }
    if (state.captcha) throw new Error('分享页要求验证码，CDP 无法自动完成');
    if (isBaiduShareListReady(state)) {
      log('分享文件列表已就绪', { targetId: target.id, extractionAttempts, reopenAttempts });
      return targetWithShareState(target, state);
    }
    if (state.failureText) {
      if (state.readyState !== 'complete') { await runtime.sleep(500); continue; }
      const signature = `${target.id}|${state.documentId}|${state.url}|${state.failureText}`;
      if (failureObservation?.signature !== signature) failureObservation = { signature, time: runtime.now() };
      if (runtime.now() - failureObservation.time < 1500) { await runtime.sleep(500); continue; }
      if (!failureRechecked && /删除|过期|取消|不存在/.test(state.failureText)) {
        failureDocumentId = state.documentId;
        failureRechecked = true;
        failureObservation = undefined;
        if (!await reopen('重新核实分享失效提示')) {
          throw new ShareNavigationError({ message: '百度网盘分享页异常，未能重新加载核实，尚未确认链接失效' });
        }
        await runtime.sleep(500);
        continue;
      }
      if (failureRechecked && (!state.documentId || state.documentId === failureDocumentId)) {
        if (runtime.now() - navigationStarted < 8000) { await runtime.sleep(500); continue; }
        throw new ShareNavigationError({ message: '百度网盘分享页重新加载未完成，尚未确认链接失效，请重试连接' });
      }
      throw new Error(`分享链接不可用：${state.failureText}`);
    }
    failureObservation = undefined;
    if (state.needsCode) {
      const previous = extracts.get(target.id);
      if ((!previous || runtime.now() - previous.time >= 5000) && (previous?.attempts ?? 0) < 2) {
        extracts.set(target.id, { attempts: (previous?.attempts ?? 0) + 1, time: runtime.now() });
        extractionAttempts++;
        log('检测到提取码表单，提交提取后继续核验文件列表', { targetId: target.id, extractionAttempts });
        await runtime.extract(target, share).catch(error => {
          if (!isNavigationDuringEvaluate(error)) throw error;
        });
        lastProgress = runtime.now();
      } else if (runtime.now() - lastProgress >= 15_000) {
        await reopen('提取码已提交，但页面仍未进入文件列表');
      }
    } else if (isChromeErrorUrl(state.url)) {
      await reopen('分享页网络加载失败');
    } else if (!state.text.trim() && !state.hasShareMetadata && runtime.now() - lastProgress >= (state.readyState === 'loading' ? 20_000 : 8000) && !reloaded.has(target.id)) {
      reloaded.add(target.id);
      log('分享页面持续空白，通过 CDP 刷新一次', { targetId: target.id });
      await runtime.reload(target).catch(error => log(`刷新分享页失败：${errorMessage(error)}`));
      lastProgress = runtime.now();
    } else if (runtime.now() - lastProgress >= 20_000) {
      await reopen('页面加载或重定向长时间没有进展');
    }
    await runtime.sleep(500);
  }
  if (lastReadError) log('分享页最后一次状态读取错误', { error: lastReadError });
  const targets = await runtime.targets().catch(() => []);
  const publicStatus = await runtime.probeHttpStatus?.().catch(() => undefined);
  const httpDetail = publicStatus ? `；原分享链接只读复查（未登录）HTTP ${publicStatus}` : "";
  const summary = lastState
    ? `页面路径=${lastState.url.split(/[?#]/)[0]}；readyState=${lastState.readyState}；needsCode=${lastState.needsCode}；hasShareMetadata=${lastState.hasShareMetadata}；页面文本=${compactText(lastState.text)}`
    : `当前页面=${targets.map(target => target.type + ':' + compactText(target.title || target.url, 80)).join(' | ') || '无'}`;
  throw new Error(`没有进入分享文件列表。提取尝试=${extractionAttempts}；重新打开=${reopenAttempts}；${summary}${httpDetail}${lastReadError ? '；状态读取失败=' + lastReadError : ''}`);
}

async function waitForShareList(port: number, share: ShareInfo, preferredTargets: CdpTarget[] = []) {
  return waitForShareReadyTarget(port, share, preferredTargets);
}

/** Opens and verifies a share without saving it to the account or downloading files. */
export async function openBaiduNetdiskSharePage(share: ShareInfo, port = 9337) {
  await ensureBaiduCdpPort(port);
  return waitForShareList(port, share, [await openSharePage(port, share)]);
}

type SavedShareResult = {
  shareUrl?: string;
  fileName: string;
  savedPath: string;
  fsId: number | string;
  resourceRootName: string;
  resourceRootPath: string;
  resourceRootFsId: number | string;
  alreadySaved: boolean;
  locateSource: string;
  shareStructure: "wrapped" | "flat";
  transferredItemCount: number;
  remoteVideos: BaiduNetdiskRemoteVideoListing;
  productionImages: BaiduNetdiskRemoteOwnershipListing["files"];
  remoteOwnership: BaiduNetdiskRemoteOwnershipListing;
  remotePosters: BaiduNetdiskRemotePosterListing;
  remoteAiProductionProofs: BaiduNetdiskRemoteAiProductionProofListing;
  remoteMetadata: BaiduNetdiskRemoteMetadataListing;
  temporaryTransfer?: import("../domain/types.js").BaiduNetdiskTemporaryTransfer;
};

type SaveShareOptions = {
  localArchiveFallback?: boolean;
  discoverProductionProofs?: boolean;
  posterFilesOnly?: boolean;
  videoBundleMode?: boolean;
  videoBundleCovers?: { directory: string; files: { server_filename: string; path: string; size: number; md5?: string; fs_id?: string | number }[] };
  videoVersionTitle?: string;
  videoRecreation?: boolean;
  batchVideoTransfers?: boolean;
  normalizedVideoEpisodeCount?: number;
  expectedEpisodeCount?: number;
  videoParentDirectoryName?: string;
  videoSharePassword?: string;
  onVideoProgress?: (progress: { completed: number; total: number; stage: string }) => void;
  isolatedRoot?: boolean;
  isolatedRootUnique?: boolean;
};

/** Self-contained: serialized into the Baidu page, without Node imports. */
export function sanitizeBaiduPageFileName(
  value: string,
  options: { fallback?: string; replacement?: string; maxLength?: number } = {},
) {
  const fallback = String(options.fallback || "file").trim() || "file";
  const replacement = String(options.replacement || "-");
  const maxLength = Number.isFinite(options.maxLength) ? options.maxLength! : 120;
  const cleaned = Array.from(String(value || ""), (character) =>
    character.charCodeAt(0) <= 0x1f || '<>:"/\\|?*'.includes(character)
      ? replacement
      : character,
  ).join("")
    .replace(/[. ]+$/g, "")
    .trim();
  const bounded = cleaned.slice(0, maxLength).replace(/[. ]+$/g, "");
  return bounded || fallback;
}

export async function saveShareToOwnNetdisk(
  target: CdpTarget,
  share: ShareInfo,
  options: SaveShareOptions = {},
  onTemporaryTransferCreated?: BaiduNetdiskShareDownloadOptions["onTemporaryTransferCreated"],
) {
  const batchTransfers = Boolean(options.batchVideoTransfers && options.videoRecreation);
  return withPage(target, async (page) => {
    const temporaryTransferNotifications: Promise<void>[] = [];
    // Subscribe only for the transfer script, before attaching the listener so
    // buffered messages from a previous transfer cannot be attributed to this one.
    await page.send("Runtime.enable");
    log(options.posterFilesOnly ? "仅转存封面候选到临时目录，不转存视频或完整资源" : options.isolatedRoot ? "保存分享目录到干净的网盘中转目录" : "保存分享目录到我的网盘");
    const stopConsoleForwarding = page.onConsole((message) => {
      if (message.startsWith("[baidu-video-progress] ")) {
        try {
          const progress = JSON.parse(message.slice("[baidu-video-progress] ".length));
          if (Number.isInteger(progress.completed) && Number.isInteger(progress.total)
            && progress.total === (options.videoRecreation ? Math.ceil((options.normalizedVideoEpisodeCount ?? 0) * 0.6) : options.normalizedVideoEpisodeCount)
            && progress.completed >= 0 && progress.completed <= progress.total && typeof progress.stage === "string") {
            options.onVideoProgress?.(progress);
          }
        } catch (error) { warn("记录转存进度失败", { error }); }
        return;
      }
      if (message.startsWith("[baidu-temp-transfer] ")) {
        try {
          const transfer = JSON.parse(message.slice("[baidu-temp-transfer] ".length));
          temporaryTransferNotifications.push(
            Promise.resolve(onTemporaryTransferCreated?.(transfer)).then(() => undefined),
          );
        } catch (error) {
          warn("记录网盘中转目录失败", { error });
        }
        return;
      }
      const prefix = ["[baidu-transfer] ", "[baidu] "].find((candidate) => message.startsWith(candidate));
      if (!prefix) return;
      const forwardedMessage = message.slice(prefix.length);
      if (/失败|超时|未匹配|重试/.test(forwardedMessage)) warn(forwardedMessage);
      else log(forwardedMessage);
    });
    try {
      // The console calls inside this injected script are its message bridge back to the logger above.
      const result = await page.evaluate<SavedShareResult | { localArchive: ArchiveSource }>(
      `
(async () => {
  const SHARE_LIST_MAX_PAGES = ${SHARE_LIST_MAX_PAGES};
  const OWN_NETDISK_DIR_LIST_MAX_PAGES = ${OWN_NETDISK_DIR_LIST_MAX_PAGES};
  const OWN_NETDISK_DIR_LIST_PAGE_SIZE = ${OWN_NETDISK_DIR_LIST_PAGE_SIZE};
  const REMOTE_DIR_ENTRY_SAMPLE_LIMIT = ${REMOTE_DIR_ENTRY_SAMPLE_LIMIT};
  const REMOTE_VIDEO_SCAN_MAX_DEPTH = ${REMOTE_VIDEO_SCAN_MAX_DEPTH};
  const REMOTE_VIDEO_SCAN_MAX_DIRS = ${REMOTE_VIDEO_SCAN_MAX_DIRS};
  const isBaiduNetdiskIncompleteProgressDirectoryName = ${isBaiduNetdiskIncompleteProgressDirectoryName.toString()};
  const isGenericMaterialDirectoryName = ${isGenericBaiduNetdiskMaterialDirectoryName.toString()};
  const planSyncItem = ${planBaiduNetdiskSyncItem.toString()};
  const strictlyIdenticalFile = ${areBaiduNetdiskFilesStrictlyIdentical.toString()};
  // This helper runs inside the Baidu page and therefore cannot import the Node file-utils package.
  const safeFileName = ${sanitizeBaiduPageFileName.toString()};

  for (const item of document.querySelectorAll(
    ".dialog-close,#dialog1 .close,#moduleDownloadDialog .dialog-close,.nd-dialog-close",
  )) {
    if (item instanceof HTMLElement) item.click();
  }

  const shareLink = ${JSON.stringify(share.link)};
  const pwd = ${JSON.stringify(share.pwd)};
  let expectedName = ${JSON.stringify(share.name)};
  const isolateRoot = ${JSON.stringify(options.isolatedRoot ?? options.posterFilesOnly ?? false)};
  const isolateRootUnique = ${JSON.stringify(options.isolatedRootUnique ?? options.posterFilesOnly ?? false)};
  const shouldUseSourceName = ${JSON.stringify(share.name === DEFAULT_BAIDU_NETDISK_SHARE_NAME)};
  const shareUrl = new URL(shareLink);
  const surl = shareUrl.pathname.split("/s/")[1]?.replace(/^1/, "") || "";
  if (!surl) throw new Error("分享链接没有解析出 surl");

  const getLocal = (key) => {
    try {
      return globalThis.locals?.get?.(key) ?? "";
    } catch {
      return "";
    }
  };
  const pageRequest = ${serializeBaiduPageRequest()};
  const jsonFetch = (url, init) => pageRequest(url, init);
  const compactJson = (value) => {
    try {
      return JSON.stringify(value).replace(/\\s+/g, " ").slice(0, 800);
    } catch {
      return String(value).slice(0, 800);
    }
  };
  const readBalancedObject = (text, marker, fromIndex = 0) => {
    const markerIndex = text.indexOf(marker, fromIndex);
    if (markerIndex < 0) return undefined;
    const start = text.indexOf("{", markerIndex + marker.length);
    if (start < 0) return undefined;

    let depth = 0;
    let quote = "";
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (quote) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\\\") {
          escaped = true;
        } else if (char === quote) {
          quote = "";
        }
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) return { value: text.slice(start, index + 1), nextIndex: index + 1 };
      }
    }
    return undefined;
  };
  const parseLocalsFromHtml = (html) => {
    const parsed = [];
    let fromIndex = 0;
    while (fromIndex < html.length) {
      const objectText = readBalancedObject(html, "locals.mset(", fromIndex);
      if (!objectText) break;
      fromIndex = objectText.nextIndex;
      try {
        parsed.push(JSON.parse(objectText.value));
      } catch {
        // Ignore non-JSON locals blocks.
      }
    }
    return parsed;
  };
  const pickString = (...values) => {
    for (const value of values) {
      if (value !== undefined && value !== null && String(value)) return String(value);
    }
    return "";
  };
  const matchString = (text, pattern) => text.match(pattern)?.[1] || "";

  const verifyParams = new URLSearchParams({
    surl,
    t: String(Date.now()),
    channel: "chunlei",
    web: "1",
    app_id: "250528",
    bdstoken: String(getLocal("bdstoken") || ""),
    clienttype: "0",
  });
  const verifyBody = new URLSearchParams({
    pwd,
    vcode: "",
    vcode_str: "",
  });
  const verified = await jsonFetch("/share/verify?" + verifyParams.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body: verifyBody,
  });
  if (verified.errno !== 0) {
    throw new Error("分享提取码校验失败：" + compactJson(verified));
  }

  const randsk = String(verified.randsk || verified.sekey || verified.bdclnd || "");
  if (randsk) {
    localStorage.setItem(surl + "_bdclnd", randsk);
    document.cookie = "BDCLND=" + encodeURIComponent(randsk) + "; path=/";
  }

  const sharePageHtml = await pageRequest(shareLink, {}, "text");

  const localsBlocks = parseLocalsFromHtml(sharePageHtml);
  const pageData = (() => {
    try {
      return globalThis.yunData && typeof globalThis.yunData === "object" ? globalThis.yunData : {};
    } catch {
      return {};
    }
  })();
  const fileNameOf = (item) => String(item?.server_filename || item?.filename || item?.path?.split("/")?.pop() || "");
  const fileFsIdOf = (item) => item?.fs_id || item?.fsid || item?.id;
  const fileListOf = (item) => Array.isArray(item?.file_list) ? item.file_list : [];
  const blockShareId = (item) => pickString(item?.shareid, item?.share_id);
  const blockShareUk = (item) => pickString(item?.share_uk, item?.shareuk, item?.uk);
  const blockToken = (item) => pickString(item?.bdstoken, item?.bdstoken_value);
  const normalizeDir = (dir) => "/" + String(dir || "").split("/").filter(Boolean).join("/");
  const isExpectedFile = (item) => {
    const name = fileNameOf(item);
    return name === expectedName || Boolean(name && (name.includes(expectedName) || expectedName.includes(name)));
  };
  // Fresh HTML belongs to this verified share. The reused client page can keep
  // yunData from its previous share, including /sharelink virtual paths.
  const freshCandidates = localsBlocks.filter((item) => item && typeof item === "object");
  const candidates = freshCandidates.some((item) => blockShareId(item) && blockShareUk(item))
    ? freshCandidates : [pageData, ...freshCandidates].filter((item) => item && typeof item === "object");
  const completeFileBlock =
    candidates.find((item) => fileListOf(item).some(isExpectedFile) && blockShareId(item) && blockShareUk(item)) ||
    candidates.find((item) => fileListOf(item).length > 0 && blockShareId(item) && blockShareUk(item)) ||
    {};
  const fallbackFileBlock =
    candidates.find((item) => fileListOf(item).some(isExpectedFile)) ||
    candidates.find((item) => fileListOf(item).length > 0) ||
    {};
  const metadataBlock =
    completeFileBlock && (blockShareId(completeFileBlock) || blockShareUk(completeFileBlock))
      ? completeFileBlock
      : candidates.find((item) => blockShareId(item) && blockShareUk(item)) || {};
  const token = pickString(
    blockToken(metadataBlock),
    blockToken(fallbackFileBlock),
    getLocal("bdstoken"),
    matchString(sharePageHtml, /bdstoken["']?\\s*[:=]\\s*["']([^"']+)/),
  );
  const shareId = pickString(
    blockShareId(metadataBlock),
    blockShareId(fallbackFileBlock),
    matchString(sharePageHtml, /shareid["']?\\s*[:=]\\s*["']?(\\d+)/),
  );
  const shareUk = pickString(
    blockShareUk(metadataBlock),
    blockShareUk(fallbackFileBlock),
    matchString(sharePageHtml, /share_uk["']?\\s*[:=]\\s*["']?(\\d+)/),
  );
  if (!shareId || !shareUk) {
    throw new Error("分享页 HTML 没有解析到 shareid/share_uk，无法保存到我的网盘");
  }
  const shareListAttempts = [];
  const htmlFileList = fileListOf(completeFileBlock).length > 0
    ? fileListOf(completeFileBlock)
    : fileListOf(fallbackFileBlock);
  const createDirectoryCache = ${createBaiduDirectoryCache.toString()};
  const createShareReader = ${createBaiduShareDirectoryReader.toString()};
  const shareReader = createShareReader({
    request: jsonFetch, shareId, shareUk, token, maxPages: SHARE_LIST_MAX_PAGES,
    fallbackRoots: htmlFileList, onFailure: (message) => shareListAttempts.push(message),
  });
  const shareDirectoryCache = createDirectoryCache(shareReader.load);
  const extractedPaths = [];
  const isExtracted = path => extractedPaths.some(root => path === root || path.startsWith(root + "/"));
  const fetchShareFileList = (dir = "/") => isExtracted(dir) ? listOwnDir(dir) : shareDirectoryCache.get(normalizeDir(dir));
  let apiFileList;
  try {
    apiFileList = await fetchShareFileList();
  } catch (error) {
    // A missing/invalid share root or expired login must not fall through to
    // cached HTML entries and start a transfer with stale file identities.
    if (/errno=-(?:6|9)\\b|8001|8011|BAIDU_NETDISK_(?:RISK|IDENTITY)/.test(String(error?.message || error))) throw error;
    shareListAttempts.push("error=" + String(error?.message || error));
  }
  // A successful empty root is authoritative; do not resurrect old HTML files.
  const fileList = apiFileList ?? htmlFileList;
  let transferableFiles = fileList.filter((item) => Boolean(fileFsIdOf(item)));
  if (transferableFiles.length === 0) {
    throw new Error(
      "分享页没有解析到可转存文件元数据，无法保存到我的网盘。share/list=" +
        shareListAttempts.slice(-5).join(" | ")
    );
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const attempts = [];
  const itemName = (item) => String(item?.server_filename || item?.path?.split("/")?.pop() || "");
  const itemPath = (item) => String(item?.path || "");
  const itemFsId = (item) => String(item?.fs_id || item?.fsid || item?.id || "");
  const joinPath = (dir, name) => normalizeDir(normalizeDir(dir) + "/" + name);
  const parentPathOf = (path) => {
    const parts = normalizeDir(path).split("/").filter(Boolean);
    parts.pop();
    return "/" + parts.join("/");
  };
  const itemIsDir = (item) => Number(item?.isdir ?? item?.is_dir ?? 0) === 1;
  const itemSize = (item) => Number(item?.size ?? 0);
  const itemMd5 = (item) => String(item?.md5 || item?.server_md5 || "").toLowerCase();
  const compatibleItem = (source, target) => {
    if (itemIsDir(source) !== itemIsDir(target)) return false;
    if (itemIsDir(source)) return true;
    const sourceMd5 = itemMd5(source);
    const targetMd5 = itemMd5(target);
    if (sourceMd5 && targetMd5 && sourceMd5 !== targetMd5) return false;
    const sourceSize = itemSize(source);
    const targetSize = itemSize(target);
    return sourceSize <= 0 || targetSize <= 0 || sourceSize === targetSize;
  };
  const ownDirListFailureMessage = (dir, data) => {
    const apiMessage = String(data?.show_msg || data?.errmsg || data?.message || "");
    const hint =
      data?.errno === 1 || data?.errno === 4
        ? "。通常是百度网盘客户端登录态、bdstoken 或接口临时风控异常；请先确认客户端已登录，必要时重启为 CDP 模式后重试"
        : "";
    return (
      "读取我的网盘目录失败：" +
      dir +
      "；" +
      (apiMessage ? apiMessage + "；" : "") +
      "errno=" +
      String(data?.errno ?? "-") +
      (data?.request_id ? "；request_id=" + String(data.request_id) : "") +
      hint +
      "；" +
      compactJson(data)
    );
  };
  const fetchOwnDirPage = async (normalizedDir, page) => {
    const params = new URLSearchParams({
      dir: normalizedDir,
      order: "name",
      desc: "0",
      showempty: "0",
      num: String(OWN_NETDISK_DIR_LIST_PAGE_SIZE),
      page: String(page),
      t: String(Date.now()),
      channel: "chunlei",
      web: "1",
      app_id: "250528",
      bdstoken: token,
      clienttype: "0",
    });
    // Read retries (three total attempts) are centralized in jsonFetch.
    return await jsonFetch("/api/list?" + params.toString());
  };
  const ownDirectoryCache = createDirectoryCache(async (normalizedDir) => {
    const results = [];
    for (let page = 1; page <= OWN_NETDISK_DIR_LIST_MAX_PAGES; page += 1) {
      const data = await fetchOwnDirPage(normalizedDir, page);
      if (data.errno !== 0) {
        throw new Error(ownDirListFailureMessage(normalizedDir, data));
      }
      if (!Array.isArray(data.list)) throw new Error("读取我的网盘目录返回不完整列表：" + normalizedDir);
      const list = data.list;
      results.push(...list);
      if (list.length < OWN_NETDISK_DIR_LIST_PAGE_SIZE && !data.has_more) return results;
    }
    throw new Error("我的网盘目录分页超出安全上限，已停止转存：" + normalizedDir);
  });
  const listOwnDir = (dir, forceRefresh = false) => ownDirectoryCache.get(normalizeDir(dir), forceRefresh);
  const sekey =
    localStorage.getItem(surl + "_bdclnd") ||
    (document.cookie.match(/(?:^|; )BDCLND=([^;]+)/) || [])[1] ||
    "";
  const transferParams = new URLSearchParams({
    shareid: shareId,
    from: shareUk,
    sekey: decodeURIComponent(sekey),
    ondup: "newcopy",
    async: "1",
    channel: "chunlei",
    web: "1",
    app_id: "250528",
    bdstoken: token,
    clienttype: "0",
  });

  // Match the request context used by Baidu's current share-v2 client.
  const baiduid = (document.cookie.match(/(?:^|; )BAIDUID=([^;]+)/) || [])[1] || "";
  if (baiduid && typeof globalThis.btoa === "function") {
    try { transferParams.set("logid", globalThis.btoa(decodeURI(baiduid))); } catch {}
  }
  if (/msg=132|devuid/.test(location.search || "")) transferParams.set("clienttype", "8");

  const findOwnItem = async (dir, name, forceRefresh = false) =>
    (await listOwnDir(dir, forceRefresh)).find((item) => itemName(item) === name);
  const ownSearchCache = createDirectoryCache(async (name) => {
    const results = [];
    const pageSize = 1000;
    for (let page = 1; page <= OWN_NETDISK_DIR_LIST_MAX_PAGES; page += 1) {
      const params = new URLSearchParams({
        key: String(name),
        recursion: "1",
        order: "name",
        desc: "0",
        num: String(pageSize),
        page: String(page),
        channel: "chunlei",
        web: "1",
        app_id: "250528",
        bdstoken: token,
        clienttype: "0",
      });
      const data = await jsonFetch("/api/search?" + params.toString());
      if (data.errno !== 0) {
        attempts.push("search own item errno=" + data.errno + " name=" + name);
        throw new Error("搜索我的网盘失败：errno=" + data.errno);
      }
      const list = Array.isArray(data.list) ? data.list : [];
      results.push(...list.filter((item) => itemName(item) === name));
      if (!data.has_more && list.length < pageSize) return results;
    }
    throw new Error("网盘搜索分页超出安全上限，已停止转存：" + name);
  });
  const searchOwnItems = async (name) => {
    try {
      return (await ownSearchCache.get(String(name))).filter(item => !itemPath(item).startsWith("/DramaBridge云解压/"));
    } catch (error) {
      if (/8001|8011|BAIDU_NETDISK_RISK/.test(String(error?.message || error))) throw error;
      // Global search is only an optional reuse aid. If it is unavailable,
      // continue with exact directory lookup and transfer reconciliation;
      // failed/partial search responses remain uncached.
      attempts.push("网盘搜索暂不可用，回退目录核验：" + String(error?.message || error));
      return [];
    }
  };
  const createOwnDirectory = async (destinationDir, name) => {
    const normalizedDestinationDir = normalizeDir(destinationDir);
    const targetPath = joinPath(normalizedDestinationDir, name);
    const existing = await findOwnItem(normalizedDestinationDir, name);
    if (existing) {
      if (!itemIsDir(existing)) {
        throw new Error("我的网盘存在同名文件，不能创建素材目录：" + targetPath);
      }
      return existing;
    }

    const createParams = new URLSearchParams({
      a: "commit",
      channel: "chunlei",
      web: "1",
      app_id: "250528",
      bdstoken: token,
      clienttype: "0",
    });
    const createBody = new URLSearchParams({
      path: targetPath,
      isdir: "1",
      block_list: "[]",
      method: "post",
    });
    const created = await jsonFetch("/api/create?" + createParams.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: createBody,
    });
    if (created.errno === 0) {
      ownDirectoryCache.invalidate(normalizedDestinationDir);
      ownSearchCache.invalidate();
      return created;
    }
    if (created.errno === 2) {
      const collided = await findOwnItem(normalizedDestinationDir, name, true);
      if (collided && itemIsDir(collided)) return collided;
    } else {
      throw new Error(
        "创建网盘剧目录失败：" +
          String(created.show_msg || created.errmsg || created.message || "百度接口返回异常") +
          "；errno=" +
          String(created.errno),
      );
    }
    throw new Error(
      "创建网盘剧目录发生冲突但未找到可复用目录：" + targetPath + "；" + compactJson(created),
    );
  };
  const copyOwnFileToDestination = async (source, destinationDir, name) => {
    const sourcePath = normalizeDir(itemPath(source));
    const normalizedDestinationDir = normalizeDir(destinationDir);
    const targetPath = joinPath(normalizedDestinationDir, name);
    const params = new URLSearchParams({
      opera: "copy",
      async: itemIsDir(source) ? "0" : "2",
      onnest: "fail",
      channel: "chunlei",
      web: "1",
      app_id: "250528",
      bdstoken: token,
      clienttype: "0",
    });
    const body = new URLSearchParams({
      filelist: JSON.stringify([{ path: sourcePath, dest: normalizedDestinationDir, newname: name }]),
    });
    console.log("[baidu-transfer] 复用网盘中已保存的相同文件：" + sourcePath + " -> " + targetPath);
    const copied = await jsonFetch("/api/filemanager?" + params.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
      body,
    });
    if (copied.errno !== 0) {
      throw new Error(
        "复制网盘已有素材到当前剧目目录失败：" + targetPath +
          "；errno=" + String(copied.errno) +
          (copied.request_id ? "；request_id=" + String(copied.request_id) : "") +
          (copied.errmsg || copied.show_msg ? "；message=" + String(copied.errmsg || copied.show_msg) : ""),
      );
    }
    ownDirectoryCache.invalidate(normalizedDestinationDir);
    ownSearchCache.invalidate();
    const located = await waitForOwnItem(source, normalizedDestinationDir, 70000);
    if (located) return located;
    throw new Error("复制网盘已有素材后未在目标目录找到文件：" + targetPath);
  };
  const waitForOwnItem = async (source, destinationDir, timeoutMs) => {
    const name = fileNameOf(source);
    const startedAt = Date.now();
    let pollDelay = 1500;
    while (Date.now() - startedAt < timeoutMs) {
      const located = await findOwnItem(destinationDir, name, true);
      if (located) {
        if (!compatibleItem(source, located)) {
          const conflict = new Error("转存后出现不兼容的同名素材：" + joinPath(destinationDir, name));
          conflict.code = "TARGET_CONFLICT";
          throw conflict;
        }
        return located;
      }
      await sleep(Math.min(pollDelay, Math.max(0, timeoutMs - (Date.now() - startedAt))));
      pollDelay = Math.min(pollDelay * 1.5, 6000);
    }
    return undefined;
  };
  const transferOne = async (source, destinationDir, materialKind = "video") => {
    const name = fileNameOf(source);
    const allowedCover = ${JSON.stringify(options.videoRecreation ?? false)}
      && materialKind === "cover" && destinationDir.endsWith("/封面")
      && /\\.(png|jpg|jpeg|webp)$/i.test(name);
    if (materialKind !== "archive" && ${JSON.stringify(options.normalizedVideoEpisodeCount ?? 0)} > 0
      && (itemIsDir(source) || (!/\\.(?:mp4|mov)$/i.test(name) && !allowedCover))) {
      throw new Error("视频转存模式仅支持 MP4/MOV 视频及指定封面，禁止转存目录或其他文件：" + name);
    }
    const existing = await findOwnItem(destinationDir, name);
    if (existing) {
      if (!compatibleItem(source, existing)) {
        const conflict = new Error("目标目录存在不兼容的同名素材：" + joinPath(destinationDir, name));
        conflict.code = "TARGET_CONFLICT";
        throw conflict;
      }
      return { item: existing, transferred: false };
    }

    if (isExtracted(itemPath(source))) {
      return { item: await copyOwnFileToDestination(source, destinationDir, name), transferred: true };
    }
    const transferBody = new URLSearchParams({
      fsidlist: JSON.stringify([fileFsIdOf(source)]),
      path: normalizeDir(destinationDir),
    });
    const timeoutRequestIds = [];
    const maxTransferAttempts = 1 + ${batchTransfers ? 10 : 5};
    for (let transferAttempt = 1; transferAttempt <= maxTransferAttempts; transferAttempt += 1) {
      console.log(
        "[baidu-transfer] 提交网盘转存：" +
          name +
          (transferAttempt > 1 ? "（第" + transferAttempt + "次尝试）" : ""),
      );
      let transferred;
      try {
        transferred = await jsonFetch("https://pan.baidu.com/share/transfer?" + transferParams.toString(), {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Requested-With": "XMLHttpRequest" },
          body: transferBody,
        });
      } catch (error) {
        const detail = String(error?.message || error);
        if (/BAIDU_NETDISK_(?:RISK|IDENTITY)/.test(detail)
          || !/HTTP (?:404|408|5\\d\\d)|接口请求超时|网络请求失败|Failed to fetch|fetch failed|NetworkError/i.test(detail)) throw error;
        // Verify uncertain writes before replaying: a lost response may hide success.
        transferred = { errno: 4, requestFailure: detail };
      }
      // Both successful and uncertain writes invalidate prior negative searches.
      ownDirectoryCache.invalidate(normalizeDir(destinationDir));
      ownSearchCache.invalidate();
      const message = String(transferred.show_msg || transferred.errmsg || transferred.message || "");
      if (transferred.errno === -6 || message.includes("账户已过期") || message.includes("重新登陆")) {
        throw new Error("百度网盘账号登录已过期，请在百度网盘客户端重新登录后再下载");
      }
      if (transferred.errno === 4 || transferred.errno === 1504) {
        if (transferred.request_id) timeoutRequestIds.push(String(transferred.request_id));
        console.log(
          "[baidu-transfer] 百度转存请求异常或超时，正在回查后台结果：" +
            name +
            (transferred.request_id ? "，request_id=" + String(transferred.request_id) : ""),
        );
        const locatedAfterTimeout = await waitForOwnItem(source, destinationDir, 20000);
        if (locatedAfterTimeout) {
          console.log("[baidu-transfer] 已确认后台转存完成：" + name);
          return { item: locatedAfterTimeout, transferred: true };
        }
        if (transferAttempt < maxTransferAttempts) {
          console.log("[baidu-transfer] 后台暂未发现素材，准备安全重试：" + name);
          await sleep(5000);
          const locatedBeforeRetry = await findOwnItem(destinationDir, name, true);
          if (locatedBeforeRetry) {
            if (!compatibleItem(source, locatedBeforeRetry)) {
              const conflict = new Error("重试前发现不兼容的同名素材：" + joinPath(destinationDir, name));
              conflict.code = "TARGET_CONFLICT";
              throw conflict;
            }
            return { item: locatedBeforeRetry, transferred: true };
          }
          continue;
        }
        throw new Error(
          "保存分享到网盘失败：已自动重试" + (maxTransferAttempts - 1) + "次，回查目标目录仍未发现素材" +
            (transferred.requestFailure ? "；最后请求错误=" + transferred.requestFailure : "；errno=" + String(transferred.errno)) +
            (timeoutRequestIds.length > 0 ? "；request_id=" + timeoutRequestIds.join(",") : "") +
            "；目标=" +
            joinPath(destinationDir, name),
        );
      }
      if (transferred.errno !== 0 && transferred.errno !== 2) {
        throw new Error(
          "保存分享到网盘失败：" +
            (message || "百度接口返回异常") +
            "；errno=" +
            String(transferred.errno) +
            (transferred.request_id ? "；request_id=" + String(transferred.request_id) : ""),
        );
      }
      if (transferred.errno === 2) {
        const locatedDuplicate = await waitForOwnItem(source, destinationDir, 5000);
        if (locatedDuplicate) return { item: locatedDuplicate, transferred: false };
        const compatibleDuplicates = (await searchOwnItems(name))
          .filter((item) => compatibleItem(source, item));
        const targetPath = joinPath(destinationDir, name);
        const targetDuplicate = compatibleDuplicates.find(
          (item) => normalizeDir(itemPath(item)) === targetPath,
        );
        if (targetDuplicate) {
          console.log("[baidu-transfer] 已通过网盘搜索确认目标素材存在：" + targetPath);
          return { item: targetDuplicate, transferred: false };
        }
        const existingElsewhere = compatibleDuplicates.map(itemPath).filter(Boolean);
        if (!itemIsDir(source)) {
          const identicalExistingFile = compatibleDuplicates.find(
            (item) => strictlyIdenticalFile(source, item),
          );
          if (identicalExistingFile) {
            const copied = await copyOwnFileToDestination(identicalExistingFile, destinationDir, name);
            return { item: copied, transferred: true };
          }
        }
        if (existingElsewhere.length > 0) {
          const duplicate = new Error(
            "百度返回素材已保存，但未找到可安全复用的相同文件：" +
              name +
              "；同名候选路径=" +
              existingElsewhere.slice(0, 5).join("、"),
          );
          duplicate.code = "SOURCE_ALREADY_SAVED_ELSEWHERE";
          throw duplicate;
        }
      }

      const located = await waitForOwnItem(source, destinationDir, 70000);
      if (located) return { item: located, transferred: transferred.errno === 0 };
      throw new Error(
        (transferred.errno === 2 ? "文件已存在但目标目录未找到对应素材：" : "转存后未找到目标素材：") +
          joinPath(destinationDir, name),
      );
    }
    throw new Error("保存分享到网盘失败：转存重试流程异常结束；目标=" + joinPath(destinationDir, name));
  };
  const expandedRoots = [];
  for (const entry of transferableFiles) {
    if (!itemIsDir(entry) && /[.](?:zip|rar|7z)$/i.test(fileNameOf(entry))) {
      const __name = value => value;
      const extracted = await (${extractBaiduShareArchive.toString()})(entry, {
        name: fileNameOf(entry), shareId, token, list: listOwnDir, create: createOwnDirectory,
        transfer: (archive, dir) => transferOne(archive, dir, "archive"), request: jsonFetch, wait: sleep,
        allowLocal: ${JSON.stringify(options.localArchiveFallback === true)} && transferableFiles.every(other =>
          other === entry || (!itemIsDir(other) && /[.](txt|pdf|jpg|jpeg|png)$/i.test(fileNameOf(other)))),
      });
      if (extracted.localArchive) {
        const original = extracted.localArchive;
        return { localArchive: { targetName:fileNameOf(original), savedPath:itemPath(original),
          fsId:fileFsIdOf(original), size:Number(original.size || entry.size) } };
      }
      extractedPaths.push(itemPath(extracted));
      expandedRoots.push(extracted);
    } else expandedRoots.push(entry);
  }
  transferableFiles = expandedRoots;
  if (extractedPaths.length && new Set(transferableFiles.map(fileNameOf)).size !== transferableFiles.length)
    throw new Error("解压后的顶层素材存在重名，无法合并");
  const sourceNames = transferableFiles.map(fileNameOf).filter(Boolean);
  const sourceName =
    sourceNames.find((name) => name === expectedName) ||
    sourceNames.find((name) => name.includes(expectedName) || expectedName.includes(name)) ||
    sourceNames[0] ||
    expectedName;
  if (shouldUseSourceName && sourceNames.length === 1 && sourceName) {
    expectedName = sourceName;
  }
  const safeExpectedName = safeFileName(
    String(expectedName || sourceName || "百度网盘资源"),
    { fallback: "百度网盘资源", maxLength: 180, replacement: "_" },
  );
  const topLevelDirectories = transferableFiles.filter(itemIsDir);
  const wrapperCandidate = transferableFiles.length === 1 && topLevelDirectories.length === 1
    ? topLevelDirectories[0]
    : undefined;
  const wrapperName = wrapperCandidate ? fileNameOf(wrapperCandidate) : "";
  const shareHasDramaWrapper = Boolean(
    wrapperCandidate && !isGenericMaterialDirectoryName(wrapperName),
  );
  let desiredItems = shareHasDramaWrapper
    ? await fetchShareFileList(itemPath(wrapperCandidate))
    : transferableFiles;
  desiredItems = desiredItems.filter((item) => Boolean(fileFsIdOf(item)));
  if (desiredItems.length === 0) {
    throw new Error(
      shareHasDramaWrapper
        ? "分享中的剧名目录为空或无法读取：" + itemPath(wrapperCandidate)
        : "分享根目录没有可转存素材",
    );
  }
  // Inspect the share before any write. Cover-only jobs must never transfer a
  // directory: it can contain every episode even when video downloads are off.
  const posterTransferPlan = [];
  if (${JSON.stringify(options.posterFilesOnly ?? false)}) {
    const select = ${selectBaiduPosterCandidates.toString()};
    const pending = [{ entries: desiredItems, relative: "", name: shareHasDramaWrapper ? wrapperName : safeExpectedName, depth: 0 }];
    const visited = new Set();
    const unavailableDirectories = [];
    while (pending.length) {
      const current = pending.shift();
      if (current.depth > 20 || visited.size > 2000) throw new Error("封面分享目录超出扫描安全上限");
      const images = current.entries.filter(entry => !itemIsDir(entry) && /\\.(?:png|jpe?g|bmp|webp)$/i.test(fileNameOf(entry)));
      const excluded = /权属|工程|制作证明|截图/i.test(current.relative);
      const selected = select({ imageNames: images.map(fileNameOf), directoryName: current.name,
        relativeDirectoryPath: current.relative, isResourceRoot: current.depth === 0,
        excludedScope: excluded, allowUnlabelledCandidates: true, allowNamedInExcludedScope: excluded && !/ai制作证明/i.test(current.relative),
        allowGeneratedInExcludedScope: excluded && !/ai制作证明/i.test(current.relative),
        resourceNames: [expectedName, sourceName, wrapperName].filter(Boolean) });
      for (const image of images) if (selected.names.includes(fileNameOf(image)))
        posterTransferPlan.push({ source: image, relative: current.relative, kind: selected.kind });
      for (const entry of current.entries.filter(itemIsDir)) {
        const entryPath = itemPath(entry);
        if (visited.has(entryPath)) continue;
        visited.add(entryPath);
        try {
          pending.push({ entries: await fetchShareFileList(entryPath),
            relative: [current.relative, fileNameOf(entry)].filter(Boolean).join("/"), name: fileNameOf(entry), depth: current.depth + 1 });
        } catch (error) {
          // A single stale child need not hide named covers in its siblings.
          // Propagate account, verification, transport and other failures.
          if (!/errno=-9(?:[^0-9]|$)/.test(String(error))) throw error;
          unavailableDirectories.push(entryPath);
        }
      }
    }
    if (unavailableDirectories.length) {
      const detail = "分享目录未查全（errno=-9）：" + unavailableDirectories.slice(0, 8).join("、");
      if (!posterTransferPlan.some(item => item.kind === "named")) throw new Error(detail);
      console.log("[baidu] " + detail + "；其余目录已发现明确命名的封面");
    }
    const ranks = { named: 0, directory: 1, title: 2, content: 3, root: 3, generated: 3, unlabelled: 3 };
    const bestRank = Math.min(...posterTransferPlan.map(item => ranks[item.kind] ?? 99));
    for (let index = posterTransferPlan.length - 1; index >= 0; index--)
      if ((ranks[posterTransferPlan[index].kind] ?? 99) !== bestRank) posterTransferPlan.splice(index, 1);
    if (!posterTransferPlan.length) throw new Error("分享中未发现封面候选，未转存任何原始资源");
    desiredItems = posterTransferPlan.filter(item => !item.relative).map(item => item.source);
  }

  const itemsConflict = async (source, target) => {
    if (!compatibleItem(source, target)) return true;
    if (!itemIsDir(source)) return false;

    const sourceChildren = await fetchShareFileList(itemPath(source));
    const targetChildrenByName = new Map(
      (await listOwnDir(itemPath(target))).map((item) => [itemName(item), item]),
    );
    for (const sourceChild of sourceChildren) {
      const targetChild = targetChildrenByName.get(fileNameOf(sourceChild));
      if (targetChild && await itemsConflict(sourceChild, targetChild)) return true;
    }
    return false;
  };
  const destinationHasConflict = async (destinationDir, sources) => {
    const existingByName = new Map(
      (await listOwnDir(destinationDir)).map((item) => [itemName(item), item]),
    );
    for (const source of sources) {
      const existing = existingByName.get(fileNameOf(source));
      if (existing && await itemsConflict(source, existing)) return true;
    }
    return false;
  };
  const inspectReusableDirectory = async (sources, destinationDir) => {
    const existingItems = await listOwnDir(destinationDir);
    const existingByName = new Map(existingItems.map((item) => [itemName(item), item]));
    const sourceNames = new Set(sources.map(fileNameOf));
    let matched = 0;
    let total = 0;
    let extra = existingItems.filter((item) => !sourceNames.has(itemName(item))).length;
    for (const source of sources) {
      total += 1;
      const existing = existingByName.get(fileNameOf(source));
      if (!existing) continue;
      if (!compatibleItem(source, existing)) {
        return { matched, total, extra, conflict: true };
      }
      matched += 1;
      if (itemIsDir(source)) {
        const sourceChildren = await fetchShareFileList(itemPath(source));
        const nested = await inspectReusableDirectory(sourceChildren, itemPath(existing));
        matched += nested.matched;
        total += nested.total;
        extra += nested.extra;
        if (nested.conflict) return { matched, total, extra, conflict: true };
      }
    }
    return { matched, total, extra, conflict: false };
  };
  const syncItems = async (sources, destinationDir) => {
    let transferredCount = 0;
    console.log(
      "[baidu-transfer] 检查增量转存目录：" +
        normalizeDir(destinationDir) +
        "，项目数=" +
        sources.length,
    );
    for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
      const source = sources[sourceIndex];
      const existing = await findOwnItem(destinationDir, fileNameOf(source));
      const syncPlan = planSyncItem(source, existing);
      if (syncPlan === "conflict") {
        const conflict = new Error("目标目录存在不兼容的同名素材：" + joinPath(destinationDir, fileNameOf(source)));
        conflict.code = "TARGET_CONFLICT";
        throw conflict;
      }
      if (syncPlan === "recurse-existing-directory") {
        const sourceChildren = await fetchShareFileList(itemPath(source));
        transferredCount += await syncItems(sourceChildren, itemPath(existing));
        continue;
      }
      if (syncPlan === "transfer-directory-with-recursive-fallback") {
        try {
          const result = await transferOne(source, destinationDir);
          if (result.transferred) transferredCount += 1;
          continue;
        } catch (error) {
          if (error?.code !== "SOURCE_ALREADY_SAVED_ELSEWHERE") throw error;
          console.log(
            "[baidu-transfer] 同名目录已在网盘其他位置，改为在当前剧目目录递归补传：" +
              joinPath(destinationDir, fileNameOf(source)),
          );
          const targetDirectory = await createOwnDirectory(destinationDir, fileNameOf(source));
          transferredCount += 1;
          const sourceChildren = await fetchShareFileList(itemPath(source));
          transferredCount += await syncItems(sourceChildren, itemPath(targetDirectory));
          continue;
        }
      }
      if (!existing) {
        console.log(
          "[baidu-transfer] 增量补传 " +
            (sourceIndex + 1) +
            "/" +
            sources.length +
            "：" +
            fileNameOf(source),
        );
      }
      const result = await transferOne(source, destinationDir);
      if (result.transferred) transferredCount += 1;
    }
    return transferredCount;
  };

  const stableSuffix = String(surl || shareId).replace(/[^a-zA-Z0-9]/g, "").slice(-10) || "share";
  if (${JSON.stringify(options.normalizedVideoEpisodeCount ?? 0)} > 0) {
    // tsx development transforms may retain function-name helpers in serialized code.
    const __name = (value) => value;
    return await (${transferNormalizedEpisodeVideos.toString()})({
      bundleMode: ${JSON.stringify(options.videoBundleMode)},
      bundleCovers: ${JSON.stringify(options.videoBundleCovers)},
      versionTitle: ${JSON.stringify(options.videoVersionTitle)},
      recreation: ${JSON.stringify(options.videoRecreation ?? false)},
      parentDirectoryName: ${JSON.stringify(options.videoParentDirectoryName)},
      sharePassword: ${JSON.stringify(options.videoSharePassword)},
      title: safeExpectedName, episodeCount: ${JSON.stringify(options.normalizedVideoEpisodeCount ?? 0)},
      roots: transferableFiles, listShare: fetchShareFileList, listOwn: listOwnDir,
      createDirectory: createOwnDirectory, transferOne, request: jsonFetch, token,
      batchTransferUrl: ${JSON.stringify(batchTransfers)}
        && !extractedPaths.length ? "https://pan.baidu.com/share/transfer?" + transferParams.toString() : undefined,
      identical: strictlyIdenticalFile,
      normalizeChecksum: ${normalizeBaiduMd5.toString()},
      compare: ${compareRemoteVideoDirectoryCandidates.toString()},
      subtitlePreference: ${baiduVideoSubtitleDirectoryPreference.toString()},
      collapseAliases: ${collapseIdenticalRemoteEpisodeAliases.toString()},
      episodeIndex: ${matchBaiduEpisodeIndex.toString()},
    });
  }
  let finalFileName = safeFileName(
    String(shareHasDramaWrapper ? wrapperName : safeExpectedName),
    { fallback: "百度网盘资源", maxLength: 180, replacement: "_" },
  );
  if (isolateRoot) {
    const isolatedBase = (safeExpectedName + "__" + stableSuffix).slice(0, 170);
    const uniqueSuffix = isolateRootUnique ? "__" + Date.now().toString(36).slice(-8) : "";
    finalFileName = (isolatedBase + uniqueSuffix).slice(0, 180);
  }
  const rootCandidate = isolateRoot ? undefined : await findOwnItem("/", finalFileName);
  const rootInspection = rootCandidate && itemIsDir(rootCandidate)
    ? await inspectReusableDirectory(desiredItems, itemPath(rootCandidate))
    : undefined;
  const rootIsComplete = rootInspection && !rootInspection.conflict
    && rootInspection.total > 0 && rootInspection.matched === rootInspection.total;
  // An exact complete root already answers the reuse question. Avoid recursive
  // account-wide searches (especially generic anchor names such as “视频”).
  const searchedCandidates = isolateRoot || rootIsComplete ? [] : (await searchOwnItems(finalFileName))
    .filter((item) => itemIsDir(item) && itemName(item) === finalFileName);
  const candidateByPath = new Map();
  const contentMatchedCandidatePaths = new Set();
  for (const candidate of [rootCandidate, ...searchedCandidates].filter(Boolean)) {
    if (!itemIsDir(candidate)) continue;
    candidateByPath.set(normalizeDir(itemPath(candidate)), candidate);
  }
  const anchorSource = desiredItems.find(itemIsDir) || desiredItems[0];
  if (anchorSource && !rootIsComplete && !isolateRoot) {
    const anchorMatches = (await searchOwnItems(fileNameOf(anchorSource)))
      .filter((item) => compatibleItem(anchorSource, item));
    for (const anchorMatch of anchorMatches) {
      const candidatePath = parentPathOf(itemPath(anchorMatch));
      if (candidatePath === "/") continue;
      const candidateName = candidatePath.split("/").filter(Boolean).pop() || "";
      const expectedCandidate =
        candidateName === safeExpectedName ||
        candidateName === finalFileName ||
        candidateName.startsWith(safeExpectedName + "__") ||
        Boolean(wrapperName && candidateName === wrapperName);
      if (!expectedCandidate) continue;
      const candidate = await findOwnItem(parentPathOf(candidatePath), candidateName);
      if (!candidate || !itemIsDir(candidate)) continue;
      candidateByPath.set(candidatePath, candidate);
      contentMatchedCandidatePaths.add(candidatePath);
    }
  }
  const rankedCandidates = [];
  for (const candidate of candidateByPath.values()) {
    const inspected = candidate === rootCandidate && rootInspection
      ? rootInspection : await inspectReusableDirectory(desiredItems, itemPath(candidate));
    const candidatePath = normalizeDir(itemPath(candidate));
    const requiresCompleteMatch = contentMatchedCandidatePaths.has(candidatePath);
    if (!inspected.conflict && (!requiresCompleteMatch || inspected.matched === inspected.total)) {
      rankedCandidates.push({ item: candidate, ...inspected });
    }
  }
  rankedCandidates.sort((left, right) => {
    const leftComplete = left.matched === left.total && left.total > 0 ? 1 : 0;
    const rightComplete = right.matched === right.total && right.total > 0 ? 1 : 0;
    if (leftComplete !== rightComplete) return rightComplete - leftComplete;
    if (left.matched !== right.matched) return right.matched - left.matched;
    if (left.extra !== right.extra) return left.extra - right.extra;
    const canonicalPath = joinPath("/", safeExpectedName);
    const leftIsCanonical = normalizeDir(itemPath(left.item)) === canonicalPath ? 1 : 0;
    const rightIsCanonical = normalizeDir(itemPath(right.item)) === canonicalPath ? 1 : 0;
    if (leftIsCanonical !== rightIsCanonical) return rightIsCanonical - leftIsCanonical;
    return normalizeDir(itemPath(left.item)).localeCompare(normalizeDir(itemPath(right.item)));
  });
  const bestReusableCandidate = rankedCandidates[0];
  let ownRoot =
    bestReusableCandidate && bestReusableCandidate.matched > 0
      ? bestReusableCandidate.item
      : rootCandidate;
  let locateSource = ownRoot
    ? contentMatchedCandidatePaths.has(normalizeDir(itemPath(ownRoot)))
      ? "existing-content-match"
      : normalizeDir(itemPath(ownRoot)) === joinPath("/", finalFileName)
        ? "existing-root"
        : "existing-search"
    : "";
  let transferredCount = 0;
  let createdTarget = false;
  let directWrapperTransfer = false;

  if (!ownRoot && isolateRoot) {
    ownRoot = await createOwnDirectory("/", finalFileName);
    createdTarget = true;
    locateSource = "created-isolated-root";
    console.log("[baidu-temp-transfer] " + JSON.stringify({
      path: normalizeDir(itemPath(ownRoot) || joinPath("/", finalFileName)),
      fsId: itemFsId(ownRoot),
      createdByAutomation: true,
    }));
  }

  if (ownRoot && !itemIsDir(ownRoot)) {
    ownRoot = undefined;
    locateSource = "root-name-conflict";
  }
  if (
    ownRoot &&
    await destinationHasConflict(itemPath(ownRoot), desiredItems)
  ) {
    ownRoot = undefined;
    locateSource = "root-content-conflict";
  }

  if (!ownRoot && !isolateRoot && shareHasDramaWrapper && !locateSource) {
    const directResult = await transferOne(wrapperCandidate, "/");
    ownRoot = directResult.item;
    transferredCount += directResult.transferred ? 1 : 0;
    directWrapperTransfer = true;
    locateSource = directResult.transferred ? "transferred-wrapper" : "existing-wrapper";
  }

  if (!ownRoot) {
    if (locateSource) finalFileName = (safeExpectedName + "__" + stableSuffix).slice(0, 180);
    ownRoot = await findOwnItem("/", finalFileName);
    if (ownRoot && !itemIsDir(ownRoot)) {
      throw new Error("稳定网盘中转路径被同名文件占用：" + joinPath("/", finalFileName));
    }
    if (!ownRoot) {
      ownRoot = await createOwnDirectory("/", finalFileName);
      createdTarget = true;
    }
    locateSource = locateSource
      ? createdTarget ? "created-conflict-wrapper" : "existing-conflict-wrapper"
      : createdTarget ? "created-flat-wrapper" : "existing-flat-wrapper";
  }

  let savedPath = normalizeDir(itemPath(ownRoot) || joinPath("/", finalFileName));
  finalFileName = itemName(ownRoot) || savedPath.split("/").filter(Boolean).pop() || finalFileName;
  if (${JSON.stringify(options.posterFilesOnly ?? false)}) {
    const directories = new Map([["", savedPath]]);
    for (const item of posterTransferPlan) {
      let relative = "", destination = savedPath;
      for (const part of item.relative.split("/").filter(Boolean)) {
        relative = [relative, part].filter(Boolean).join("/");
        if (!directories.has(relative)) {
          const directory = await createOwnDirectory(destination, part);
          directories.set(relative, itemPath(directory));
        }
        destination = directories.get(relative);
      }
      const result = await transferOne(item.source, destination, "cover");
      if (result.transferred) transferredCount++;
    }
  } else if (!directWrapperTransfer) {
    transferredCount += await syncItems(desiredItems, savedPath);
  }
  const expectedTransferredNames = new Set(desiredItems.map(fileNameOf).filter(Boolean));
  const actualTransferredNames = new Set((await listOwnDir(savedPath)).map(itemName));
  const missingTransferredNames = [...expectedTransferredNames].filter(
    (name) => !actualTransferredNames.has(name),
  );
  if (missingTransferredNames.length > 0) {
    throw new Error(
      "分享资源转存不完整：目标目录=" +
        savedPath +
        "；缺少=" +
        missingTransferredNames.slice(0, 10).join("、") +
        (missingTransferredNames.length > 10 ? "等" + missingTransferredNames.length + "项" : ""),
    );
  }
  const alreadySaved = !createdTarget && transferredCount === 0;
  const escapeRegExp = (value) => String(value).replace(/[\\\\^$.*+?()[\\]{}|]/g, "\\\\$&");
  const isSupportedEpisodeVideoFileName = ${isSupportedEpisodeVideoFileName.toString()};
  const videoSubtitleDirectoryPreference = ${baiduVideoSubtitleDirectoryPreference.toString()};
  const matchLeadingEpisodeIndex = ${matchBaiduLeadingEpisodeIndex.toString()};
  const classifyOwnershipProofName = ${classifyBaiduNetdiskOwnershipProofName.toString()};
  const isOwnershipProofDirectoryName = ${isBaiduNetdiskOwnershipProofDirectoryName.toString()};
  const isNamedScreenshotCandidate = ${isBaiduNamedScreenshotCandidate.toString()};
  const isMaterialImageName = ${isMaterialImageName.toString()};
  const discoverProductionProofs = ${JSON.stringify(options.discoverProductionProofs === true)};
  const isScreenshotCandidateDirectory = ${isBaiduNetdiskScreenshotCandidateDirectory.toString()};
  const selectPosterCandidates = ${selectBaiduPosterCandidates.toString()};
  const episodeBaseNames = [...new Set([expectedName, sourceName, ...sourceNames, finalFileName].filter(Boolean))];
  const episodePatterns = episodeBaseNames.flatMap((baseName) => {
    const escaped = escapeRegExp(baseName);
    return [
      new RegExp("^" + escaped + "\\\\s*[-_—–]?\\\\s*第(\\\\d+)集.*\\\\.(?:mp4|mov)$", "i"),
      new RegExp("^" + escaped + "\\\\s*(\\\\d+)\\\\s*集?.*\\\\.(?:mp4|mov)$", "i"),
    ];
  });
  episodePatterns.push(
    /^第(\\d+)集.*\\.(?:mp4|mov)$/i,
    /^(?:ep|episode|e)[\\s._-]*(\\d+)\\.(?:mp4|mov)$/i,
    /^(\\d+)\\.(?:mp4|mov)$/i,
  );
  const sharedEpisodeIndex = ${matchBaiduEpisodeIndex.toString()};
  const matchEpisodeIndex = (fileName) => {
    const sharedIndex = sharedEpisodeIndex(fileName);
    if (sharedIndex !== undefined) return sharedIndex;
    const leadingIndex = matchLeadingEpisodeIndex(fileName);
    if (leadingIndex !== undefined) return leadingIndex;

    const strongMatch = episodePatterns
      .map((pattern) => pattern.exec(fileName))
      .find((result) => result !== null);
    if (strongMatch) return Number(strongMatch[1]);

    const stem = String(fileName).replace(/\\.[^.]+$/, "");
    const trailingNumberMatch = stem.match(/(\\d{1,4})\\s*(?:集|episode|ep|e)?\\s*$/i);
    if (!trailingNumberMatch) return undefined;

    const index = Number(trailingNumberMatch[1]);
    return Number.isInteger(index) && index > 0 ? index : undefined;
  };
  const listDir = async (dir) => {
    const normalizedDir = normalizeDir(dir);
    // Reuse the same validated inventory used for transfer reconciliation.
    // Previously the material scan fetched every directory a second time.
    const results = await listOwnDir(normalizedDir);
    const debug = {
      path: normalizedDir,
      name: normalizedDir.split("/").filter(Boolean).pop() || normalizedDir,
      fsId: "",
      errno: undefined,
      count: 0,
      fileCount: 0,
      fileSizeBytes: 0,
      mp4Count: 0,
      mp4SizeBytes: 0,
      hasMore: false,
      entries: [],
    };
    debug.count = results.length;
    const directFiles = results.filter((entry) => !(itemIsDir(entry)));
    debug.fileCount = directFiles.length;
    debug.fileSizeBytes = directFiles.reduce((total, entry) => {
      const size = Number(entry?.size);
      return total + (Number.isFinite(size) && size > 0 ? size : 0);
    }, 0);
    const directMp4Files = directFiles.filter((entry) => isSupportedEpisodeVideoFileName(itemName(entry)));
    debug.mp4Count = directMp4Files.length;
    debug.mp4SizeBytes = directMp4Files.reduce((total, entry) => {
      const size = Number(entry?.size);
      return total + (Number.isFinite(size) && size > 0 ? size : 0);
    }, 0);
    debug.entries = results.slice(0, REMOTE_DIR_ENTRY_SAMPLE_LIMIT).map((entry) => {
      const name = itemName(entry);
      return {
        name,
        path: itemPath(entry) || joinPath(normalizedDir, name),
        isDir: itemIsDir(entry),
        size: Number(entry?.size) > 0 ? Number(entry.size) : undefined,
      };
    });
    return { entries: results, debug };
  };
  const scannedDirs = [];
  const scannedDirPaths = new Set();
  const rootIsOwnership = isOwnershipProofDirectoryName(finalFileName);
  const rootIsAiProductionProof = /ai制作证明/i.test(String(finalFileName).replace(/\\s+/g, ""));
  const queue = [{
    path: normalizeDir(savedPath),
    relativePath: "",
    name: finalFileName,
    fsId: itemFsId(ownRoot),
    depth: 0,
    ownershipScope: rootIsOwnership,
    aiProductionProofScope: rootIsAiProductionProof,
  }];
  const allEntriesByPath = new Map();
  const ownershipFiles = new Map();
  const productionImages = [];
  const ownershipAllFiles = new Map();
  const ownershipRoots = new Map();
  const namedPosterFiles = new Map();
  const directoryPosterFiles = new Map();
  const rootPosterFiles = new Map();
  const generatedPosterFiles = new Map();
  const contentPosterFiles = new Map();
  const titlePosterFiles = new Map();
  const unlabelledPosterFiles = new Map();
  const aiProductionProofFiles = new Map();
  const aiProductionProofRoots = new Map();
  const metadataTextFiles = new Map();
  const metadataRoots = new Map();
  if (rootIsOwnership) ownershipRoots.set(normalizeDir(savedPath), itemFsId(ownRoot));
  if (rootIsAiProductionProof) aiProductionProofRoots.set(normalizeDir(savedPath), itemFsId(ownRoot));
  const candidateDirs = [];

  while (queue.length > 0 && scannedDirs.length < REMOTE_VIDEO_SCAN_MAX_DIRS) {
    const current = queue.shift();
    if (!current || scannedDirPaths.has(current.path)) continue;
    scannedDirPaths.add(current.path);

    const listResult = await listDir(current.path);
    listResult.debug.name = current.name || listResult.debug.name;
    listResult.debug.fsId = String(current.fsId || "");
    scannedDirs.push(listResult.debug);
    const entries = listResult.entries;
    if (discoverProductionProofs) {
      for (const entry of entries) {
        const name = itemName(entry);
        if (itemIsDir(entry)) {
          if (current.imagesOnly || isBaiduNetdiskIncompleteProgressDirectoryName(name)) {
            if (current.depth >= REMOTE_VIDEO_SCAN_MAX_DEPTH) throw new Error("图片目录超过扫描深度：" + current.path);
            queue.push({ path: normalizeDir(itemPath(entry) || joinPath(current.path, name)), name,
              fsId: itemFsId(entry), depth: current.depth + 1, imagesOnly: true });
          }
        } else if (isMaterialImageName(name) || Number(entry.category) === 3) {
          productionImages.push({ name, path: itemPath(entry) || joinPath(current.path, name),
            fsId: itemFsId(entry), size: Number(entry.size) });
        }
      }
      if (current.imagesOnly) continue;
    }
    const structuralOwnershipScope = isScreenshotCandidateDirectory(
      entries.map((entry) => ({
        name: itemName(entry),
        isDirectory: itemIsDir(entry),
      })),
      current.depth,
      current.relativePath,
    );
    const currentOwnershipScope = current.ownershipScope || structuralOwnershipScope;
    if (structuralOwnershipScope && !current.ownershipScope) {
      ownershipRoots.set(current.path, current.fsId);
    }
    const directImages = entries
      .filter((entry) => !(itemIsDir(entry)) && /\\.(?:png|jpe?g|bmp|webp)$/i.test(itemName(entry)))
      .sort((left, right) => itemName(left).localeCompare(itemName(right), "zh-CN", { numeric: true }));
    const posterCandidates = selectPosterCandidates({
      imageNames: directImages.map(itemName), directoryName: String(current.name || ""),
      relativeDirectoryPath: current.relativePath,
      resourceNames: episodeBaseNames,
      isResourceRoot: current.depth === 0,
      // Finished covers may be mixed into 工程/权属. Permit explicit filenames,
      // while keeping generic proof images and AI production evidence excluded.
      excludedScope: current.ownershipScope || current.aiProductionProofScope,
      allowUnlabelledCandidates: true,
      allowNamedInExcludedScope: current.ownershipScope && !current.aiProductionProofScope,
      allowGeneratedInExcludedScope: current.ownershipScope && !current.aiProductionProofScope,
    });
    if (posterCandidates.kind === "generated") {
      console.log("[baidu] 权属目录中发现唯一生成图片海报候选（按文件名识别，非内容验证）：" + current.path + "/" + posterCandidates.names[0]);
    }
    const selectedPosterNames = new Set(posterCandidates.names);
    const selectedPosterImages = directImages.filter(entry => selectedPosterNames.has(itemName(entry)));
    const namedPosterImages = posterCandidates.kind === "named" ? selectedPosterImages : [];
    const selectedPosterPaths = new Set(selectedPosterImages.map((entry) => itemPath(entry) || joinPath(current.path, itemName(entry))));
    const namedPosterPaths = new Set(namedPosterImages.map((entry) => itemPath(entry) || joinPath(current.path, itemName(entry))));
    const directMetadataTextEntries = entries.filter((entry) =>
      !(itemIsDir(entry)) && /\\.(?:txt|md|docx?|rtf)$/i.test(itemName(entry))
    );
    if (directMetadataTextEntries.length > 0) {
      metadataRoots.set(current.path, current.fsId);
      for (const entry of entries) {
        if (itemIsDir(entry)) continue;
        const name = itemName(entry);
        if (!/\\.(?:txt|md|docx?|rtf|png|jpe?g|bmp|webp)$/i.test(name)) continue;
        const entryPath = itemPath(entry) || joinPath(current.path, name);
        metadataTextFiles.set(entryPath, {
          name,
          path: entryPath,
          fsId: itemFsId(entry),
          size: Number(entry?.size) > 0 ? Number(entry.size) : undefined,
        });
      }
    }
    const directEntriesByPath = new Map();
    for (const entry of entries) {
      const name = itemName(entry);
      const entryPath = itemPath(entry) || joinPath(current.path, name);
      if (itemIsDir(entry)) {
        if (isBaiduNetdiskIncompleteProgressDirectoryName(name)) {
          console.log("[baidu] 排除未完成进度目录：" + entryPath);
          continue;
        }
        if (current.depth >= REMOTE_VIDEO_SCAN_MAX_DEPTH) throw new Error("网盘目录深度超过扫描上限，尚未查完：" + entryPath);
        const entersOwnershipScope = !current.ownershipScope
          && isOwnershipProofDirectoryName(name);
        const entersAiProductionProofScope = !current.aiProductionProofScope && /ai制作证明/i.test(String(name).replace(/\\s+/g, ""));
        if (entersOwnershipScope) ownershipRoots.set(normalizeDir(entryPath), itemFsId(entry));
        if (entersAiProductionProofScope) aiProductionProofRoots.set(normalizeDir(entryPath), itemFsId(entry));
        queue.push({
          path: normalizeDir(entryPath),
          relativePath: joinPath(current.relativePath, name),
          name,
          fsId: itemFsId(entry),
          depth: current.depth + 1,
          ownershipScope: current.ownershipScope || entersOwnershipScope,
          aiProductionProofScope: current.aiProductionProofScope || entersAiProductionProofScope,
        });
        continue;
      }
      const lowerName = name.toLowerCase();
      const namedScreenshotCandidate = isNamedScreenshotCandidate(name);
      if ((currentOwnershipScope || namedScreenshotCandidate) && /\\.(?:png|jpe?g|bmp|webp|pdf)$/i.test(lowerName)) {
        ownershipAllFiles.set(entryPath, {
          name,
          path: entryPath,
          fsId: itemFsId(entry),
          size: Number(entry?.size) > 0 ? Number(entry.size) : undefined,
        });
      }
      if (
        /\\.(?:png|jpe?g|bmp|webp|pdf)$/i.test(lowerName)
        && (current.aiProductionProofScope || /ai制作证明/i.test(name.replace(/\\s+/g, "")))
      ) {
        aiProductionProofFiles.set(entryPath, {
          name,
          path: entryPath,
          fsId: itemFsId(entry),
          size: Number(entry?.size) > 0 ? Number(entry.size) : undefined,
          rootPath: current.path,
          rootFsId: current.fsId,
        });
        if (!aiProductionProofRoots.has(current.path)) {
          aiProductionProofRoots.set(current.path, current.fsId);
        }
      }
      if (/\\.(?:png|jpe?g|bmp|webp)$/i.test(lowerName)) {
        if (selectedPosterPaths.has(entryPath)) {
          const posterFile = {
            name,
            path: entryPath,
            fsId: itemFsId(entry),
            size: Number(entry?.size) > 0 ? Number(entry.size) : undefined,
            rootPath: current.path,
            rootFsId: current.fsId,
            posterFileOnly: posterCandidates.kind === "unlabelled" || posterCandidates.kind === "title" || currentOwnershipScope || posterCandidates.kind === "content" || posterCandidates.kind === "generated" || !/海报|封面|cover|poster/i.test(String(current.name || "")),
          };
          (posterCandidates.kind === "unlabelled" ? unlabelledPosterFiles : posterCandidates.kind === "title" ? titlePosterFiles : posterCandidates.kind === "content" ? contentPosterFiles : posterCandidates.kind === "generated" ? generatedPosterFiles : namedPosterPaths.has(entryPath) ? namedPosterFiles : posterCandidates.kind === "root" ? rootPosterFiles : directoryPosterFiles).set(entryPath, posterFile);
        }
        if (currentOwnershipScope || namedScreenshotCandidate) {
          const stem = name.replace(/\\.[^.]+$/, "");
          const indexMatch = stem.match(/(\\d{1,4})\\s*$/);
          ownershipFiles.set(entryPath, {
            index: indexMatch ? Number(indexMatch[1]) : undefined,
            name,
            path: entryPath,
            fsId: itemFsId(entry),
            size: Number(entry?.size) > 0 ? Number(entry.size) : undefined,
            proofKind: classifyOwnershipProofName(current.name + "/" + name),
          });
        }
      }
      if (!isSupportedEpisodeVideoFileName(lowerName)) continue;
      const videoFile = {
        name,
        path: entryPath,
        fsId: itemFsId(entry),
        size: Number(entry?.size) > 0 ? Number(entry.size) : undefined,
        contentHash: String(entry?.md5 || entry?.server_md5 || entry?.content_md5 || "").trim() || undefined,
      };
      directEntriesByPath.set(entryPath, videoFile);
      allEntriesByPath.set(entryPath, videoFile);
    }
    const directVideoFiles = [...directEntriesByPath.values()].sort((left, right) => left.path.localeCompare(right.path));
    candidateDirs.push({
      path: current.path,
      name: current.name || current.path.split("/").filter(Boolean).pop() || current.path,
      fsId: String(current.fsId || ""),
      depth: current.depth,
      mp4Count: directVideoFiles.length,
      mp4SizeBytes: directVideoFiles.reduce((total, file) => total + (file.size ?? 0), 0),
      videoFiles: directVideoFiles,
    });
  }
  if (queue.length) throw new Error("网盘目录数量超过扫描上限，尚未查完：" + queue[0].path);
  const allVideoFiles = [...allEntriesByPath.values()].sort((left, right) => left.path.localeCompare(right.path));
  const compareVideoDirectoryCandidates = ${compareRemoteVideoDirectoryCandidates.toString()};
  const collapseIdenticalEpisodeAliases = ${collapseIdenticalRemoteEpisodeAliases.toString()};
  const scoredCandidateDirs = candidateDirs.map((candidate) => {
    const indexedVideoFiles = candidate.videoFiles.flatMap((file) => {
      const index = matchEpisodeIndex(file.name);
      return Number.isInteger(index) && index > 0 ? [{ ...file, index }] : [];
    });
    const aliasResolution = collapseIdenticalEpisodeAliases(indexedVideoFiles);
    const recognizedIndexes = aliasResolution.files.map((file) => file.index);
    const uniqueIndexes = [...new Set(recognizedIndexes)].sort((left, right) => left - right);
    const duplicateIndexes = [...new Set(recognizedIndexes.filter(
      (index, position) => recognizedIndexes.indexOf(index) !== position,
    ))];
    const highestIndex = uniqueIndexes[uniqueIndexes.length - 1] || 0;
    const validEpisodeSequence =
      highestIndex > 0 &&
      duplicateIndexes.length === 0 &&
      uniqueIndexes.length === highestIndex &&
      uniqueIndexes.every((index, position) => index === position + 1);
    const normalizedName = String(candidate.name || "").replace(/\\s+/g, "");
    const materialDirectory = /素材|工程|花絮|片段|预告|拍摄|源文件|录屏|分镜|高光/i.test(normalizedName);
    const preferredEpisodeDirectory =
      !materialDirectory && /成片|成品|正片|剧集|视频/i.test(normalizedName);
    return {
      ...candidate,
      episodeFiles: aliasResolution.files,
      ignoredIdenticalAliases: aliasResolution.ignored,
      validEpisodeSequence,
      materialDirectory,
      subtitlePreference: videoSubtitleDirectoryPreference(candidate.path),
      preferredEpisodeDirectory,
      uniqueEpisodeCount: uniqueIndexes.length,
      recognizedVideoCount: recognizedIndexes.length,
    };
  });
  const rankedDirs = scoredCandidateDirs.sort(compareVideoDirectoryCandidates);
  const chooseComplete = ${chooseCompleteEpisodeDirectories.toString()};
  const findRepeatedContent = ${findDuplicateBaiduEpisodeContent.toString()};
  const normalizeChecksum = ${normalizeBaiduMd5.toString()};
  const expectedCount = ${JSON.stringify(options.expectedEpisodeCount ?? 0)}
    || (rankedDirs[0]?.validEpisodeSequence ? rankedDirs[0].uniqueEpisodeCount : 0);
  let completeDirs = chooseComplete(rankedDirs, expectedCount);
  if (completeDirs.length && findRepeatedContent(completeDirs.flatMap(dir => dir.episodeFiles), normalizeChecksum).length) {
    const alternative = chooseComplete(rankedDirs, expectedCount, files => !findRepeatedContent(files, normalizeChecksum).length);
    if (alternative.length) completeDirs = alternative;
  }
  const selectedVideoDir = completeDirs[0] || rankedDirs[0] || {
      path: normalizeDir(savedPath),
      name: finalFileName,
      fsId: itemFsId(ownRoot),
      mp4Count: 0,
      mp4SizeBytes: 0,
      videoFiles: [],
      episodeFiles: [],
      ignoredIdenticalAliases: [],
    };
  const selectedDirs = completeDirs.length ? completeDirs : [selectedVideoDir];
  const selectedVideoFiles = selectedDirs.flatMap(dir => dir.videoFiles);
  const files = selectedDirs.flatMap(dir => dir.episodeFiles)
    .map((file) => ({
      index: file.index,
      name: file.name,
      path: file.path,
      fsId: file.fsId,
      size: file.size,
      contentHash: file.contentHash,
    }))
    .sort((left, right) => left.index - right.index || left.path.localeCompare(right.path));
  const unmatchedVideoFiles = selectedVideoFiles.filter(
    (file) => matchEpisodeIndex(file.name) === undefined,
  );
  if (selectedVideoFiles.length > 0 && files.length === 0) {
    console.log(
      "[baidu] 集数匹配诊断：" +
        selectedVideoFiles
          .slice(0, 5)
          .map((file) => file.name + "=>" + String(matchEpisodeIndex(file.name) ?? "未匹配"))
          .join(" | "),
    );
  }
  if (unmatchedVideoFiles.length > 0) {
    console.log(
      "[baidu] 未匹配集数视频：" +
        unmatchedVideoFiles
          .slice(0, 10)
          .map((file) => file.name + "=>" + String(matchEpisodeIndex(file.name) ?? "未匹配"))
          .join(" | ") +
        (unmatchedVideoFiles.length > 10 ? " | ...另" + (unmatchedVideoFiles.length - 10) + "项" : ""),
    );
  }
  const duplicateIndexes = [...new Set(files
    .filter((file, index) => index > 0 && file.index === files[index - 1].index)
    .map((file) => file.index))];

  return {
    fileName: selectedVideoDir.name || finalFileName,
    savedPath: selectedVideoDir.path || savedPath,
    fsId: selectedVideoDir.fsId || itemFsId(ownRoot),
    resourceRootName: finalFileName,
    resourceRootPath: normalizeDir(savedPath),
    resourceRootFsId: itemFsId(ownRoot),
    alreadySaved,
    locateSource,
    shareStructure: shareHasDramaWrapper ? "wrapped" : "flat",
    transferredItemCount: transferredCount,
    temporaryTransfer: isolateRoot && createdTarget
      ? {
          path: normalizeDir(savedPath),
          fsId: itemFsId(ownRoot),
          createdByAutomation: true,
        }
      : undefined,
    remoteVideos: {
      rootPath: selectedVideoDir.path || savedPath,
      files,
      allVideoFiles,
      unmatchedVideoFiles,
      ignoredIdenticalAliases: selectedDirs.flatMap(dir => dir.ignoredIdenticalAliases).map((item) => ({
        index: item.duplicate.index,
        name: item.duplicate.name,
        path: item.duplicate.path,
        size: item.duplicate.size,
        contentHash: item.duplicate.contentHash,
        keptPath: item.kept.path,
      })),
      scannedDirs,
      duplicateIndexes,
    },
    productionImages,
    remoteOwnership: {
      files: [...ownershipFiles.values()]
        .sort((left, right) => (left.index ?? Number.MAX_SAFE_INTEGER) - (right.index ?? Number.MAX_SAFE_INTEGER) || left.path.localeCompare(right.path)),
      allFiles: [...ownershipAllFiles.values()]
        .sort((left, right) => left.path.localeCompare(right.path, "zh-CN", { numeric: true })),
      roots: [...ownershipRoots.entries()].map(([path, fsId]) => ({ path, fsId })),
      rootPath: [...ownershipRoots.keys()][0] || "",
      rootFsId: [...ownershipRoots.values()][0] || "",
    },
    remotePosters: (() => {
      const sortPosters = (files) => files.sort((left, right) =>
        Number(!left.name.includes("海报")) - Number(!right.name.includes("海报"))
        || left.name.localeCompare(right.name, "zh-CN", { numeric: true })
        || left.path.localeCompare(right.path));
      const named = sortPosters([...namedPosterFiles.values()]);
      const directory = sortPosters([...directoryPosterFiles.values()]);
      const titled = sortPosters([...titlePosterFiles.values()]);
      const rootCandidates = sortPosters([...rootPosterFiles.values()]);
      const contentCandidates = sortPosters([...contentPosterFiles.values()]);
      const candidates = named.length ? named : directory.length ? directory : titled.length ? titled : sortPosters([...rootCandidates, ...contentCandidates, ...generatedPosterFiles.values(), ...unlabelledPosterFiles.values()]);
      const titleSelection = !named.length && !directory.length && titled.length > 0;
      const roots = [...new Map(candidates.map(file => [file.rootPath, { path: file.rootPath, fsId: file.rootFsId }])).values()];
      return candidates.length
        ? { files: candidates, roots, resourceNames: titleSelection ? episodeBaseNames : undefined,
            selection: "image-content" }
        : { files: [], roots: [] };
    })(),
    remoteAiProductionProofs: {
      files: [...aiProductionProofFiles.values()]
        .sort((left, right) => left.path.localeCompare(right.path)),
      roots: [...aiProductionProofRoots.entries()].map(([path, fsId]) => ({ path, fsId })),
    },
    remoteMetadata: {
      files: [...metadataTextFiles.values()]
        .sort((left, right) => left.path.localeCompare(right.path, "zh-CN", { numeric: true })),
      textFiles: [...metadataTextFiles.values()]
        .filter((file) => /\\.(?:txt|md|docx?|rtf)$/i.test(file.name))
        .sort((left, right) => left.path.localeCompare(right.path, "zh-CN", { numeric: true })),
      roots: [...metadataRoots.entries()].map(([path, fsId]) => ({ path, fsId })),
    },
  };
})()
`,
      // Eleven 30s requests plus directory checks and backoff can exceed ten minutes.
      (batchTransfers ? 20 : 10) * 60_000,
      "转存分享目录与扫描素材",
    );

      await Promise.all(temporaryTransferNotifications);
      if ("localArchive" in result) throw new LocalArchiveRequired(result.localArchive, share);
      if (!result.savedPath) throw new Error("没有拿到保存后的网盘路径");
      return result;
    } finally {
      await Promise.allSettled(temporaryTransferNotifications);
      stopConsoleForwarding();
    }
  });
}

async function findClientPage(port: number) {
  const targets = await getTargets(port);
  const coreTargets = uniqueTargets(
    targets.filter(
      (item) =>
        item.webSocketDebuggerUrl &&
        item.url.includes("core.asar") &&
        !item.url.includes("#/bubble_menu") &&
        !item.url.includes("#/sestonMenu"),
    ),
  );
  const candidates = uniqueTargets([
    ...coreTargets.filter((target) => target.url.includes("#/searchNew")),
    ...coreTargets.filter((target) => target.url.includes("#/downloading")),
    ...coreTargets.filter((target) => target.url.includes("#/?category=all")),
    ...coreTargets.filter(
      (target) => !target.url.includes("#/workspace") && !target.url.includes("#/seston"),
    ),
    ...coreTargets,
  ]);
  const summaries: string[] = [];

  for (const candidate of candidates) {
    const state = await withPage(candidate, (page) =>
      page
        .evaluate<{
          href: string;
          body: string;
          input?: { id: string; placeholder: string };
        }>(
          `
(() => {
  const input = document.querySelector("#tags-input-ipt,input[placeholder*='网盘文件'],input[placeholder*='网盘'],input[placeholder*='搜']");
  return {
    href: location.href,
    body: document.body ? document.body.innerText.replace(/\\s+/g, " ").trim().slice(0, 120) : "",
    input: input instanceof HTMLInputElement
      ? { id: input.id || "", placeholder: input.getAttribute("placeholder") || "" }
      : undefined,
  };
})()
`,
          5000,
        )
        .catch(() => undefined),
    );
    summaries.push(
      `${candidate.url} input=${state?.input ? `${state.input.id || "-"}:${state.input.placeholder}` : "none"} text=${compactText(state?.body ?? "", 80)}`,
    );

    const input = state?.input;
    if (!input) continue;
    if (
      input.id === "tags-input-ipt" ||
      input.placeholder.includes("网盘文件") ||
      input.placeholder.includes("网盘")
    ) {
      return {
        ...candidate,
        url: state.href || candidate.url,
      };
    }
  }

  throw new Error(
    `没有找到带客户端搜索框的百度网盘页面。当前页面：${summaries.join(" | ") || "无"}`,
  );
}

async function downloadSavedFolderFromClientSearch(port: number, targetName: string) {
  const target = await findClientPage(port);
  await withPage(target, async (page) => {
    log(`客户端搜索并下载目录：${targetName}`);
    const result = await page.evaluate<{
      clicked: boolean;
      href: string;
      text: string;
      candidates: string[];
    }>(
      `
(async () => {
  const wanted = ${JSON.stringify(targetName)};
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const bodyText = () => (document.body ? document.body.innerText : "");
  const normalizedText = (item) =>
    String(item?.innerText || item?.textContent || item?.getAttribute?.("title") || "")
      .replace(/\\s+/g, " ")
      .trim();
  const isVisible = (item) => {
    if (!(item instanceof HTMLElement)) return false;
    const rect = item.getBoundingClientRect();
    const style = getComputedStyle(item);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const isIgnoredClientContainer = (item) =>
    Boolean(item.closest(
      ".link-share,.search-history-wrap,.recommend-card-transition-wrap,.all-file-recommend-area,.u-popover,.u-popper",
    ));
  const candidateNames = (row) => {
    if (!(row instanceof HTMLElement)) return [];
    const names = [];
    const push = (value) => {
      const name = String(value || "").replace(/\\s+/g, " ").trim();
      if (!name) return;
      if (/^(下载|分享|刪除|删除|重命名|更多)$/.test(name)) return;
      if (!names.includes(name)) names.push(name);
    };
    const filename = row.querySelector(".filename");
    if (filename instanceof HTMLElement) {
      push(filename.getAttribute("title"));
      push(filename.innerText || filename.textContent);
    }
    for (const item of row.querySelectorAll("[title]")) {
      push(item.getAttribute("title"));
    }
    return names;
  };
  const isFolderRow = (row, text) =>
    text.includes("文件夹") ||
    Boolean(row.querySelector("[data-category='6'],.folder,.dir,[class*=folder],[class*=Folder]"));
  const clickFoldedFolderMore = () => {
    const button = [...document.querySelectorAll("button,a,div,span")]
      .find((item) => {
        if (!(item instanceof HTMLElement) || !isVisible(item) || isIgnoredClientContainer(item)) return false;
        const text = normalizedText(item);
        return text === "查看更多" && Boolean(item.closest(".search-file,.main-content,#app"));
      });
    if (!(button instanceof HTMLElement)) return false;
    return fireClick(button);
  };
  const fireClick = (item) => {
    if (!(item instanceof HTMLElement)) return false;
    item.scrollIntoView({ block: "center", inline: "center" });
    const rect = item.getBoundingClientRect();
    for (const type of ["pointerover", "mouseover", "pointermove", "mousemove", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      item.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.x + rect.width / 2,
        clientY: rect.y + rect.height / 2,
      }));
    }
    return true;
  };
  const findSearchInput = () =>
    document.querySelector("#tags-input-ipt,input[placeholder*='网盘'],input[placeholder*='搜']");

  let input = findSearchInput();
  if (!(input instanceof HTMLInputElement)) {
    location.hash = "/?category=all&path=%2F";
    await sleep(1500);
    input = findSearchInput();
  }
  if (!(input instanceof HTMLInputElement)) {
    return { clicked: false, href: location.href, text: bodyText() };
  }

  input.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, wanted);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
  }));
  input.dispatchEvent(new KeyboardEvent("keyup", {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
  }));

  let row;
  const started = Date.now();
  let candidates = [];
  let expandedFolderResults = false;
  while (Date.now() - started < 25000) {
    const rows = [...document.querySelectorAll(".fileItemWrapSearch,.itemWrap,tr.u-table__row,dd")];
    candidates = rows
      .filter((item) => item instanceof HTMLElement && isVisible(item) && !isIgnoredClientContainer(item))
      .flatMap((item) => candidateNames(item))
      .filter((name, index, list) => list.indexOf(name) === index)
      .slice(0, 12);
    row = rows.find((item) => {
      if (!(item instanceof HTMLElement) || !isVisible(item) || isIgnoredClientContainer(item)) return false;
      const text = normalizedText(item);
      return candidateNames(item).includes(wanted) && isFolderRow(item, text);
    });
    if (row instanceof HTMLElement) break;
    if (!expandedFolderResults && clickFoldedFolderMore()) {
      expandedFolderResults = true;
      await sleep(1200);
      continue;
    }
    await sleep(500);
  }

  if (!(row instanceof HTMLElement)) {
    return { clicked: false, href: location.href, text: bodyText(), candidates };
  }

  fireClick(row);
  await sleep(250);

  let button =
    row.querySelector(".download,[title='下载']") ||
    [...row.querySelectorAll("div,span,a,button")].find(
      (item) =>
        item instanceof HTMLElement &&
        isVisible(item) &&
        !isIgnoredClientContainer(item) &&
        (normalizedText(item) === "下载" || item.getAttribute("title") === "下载"),
    );
  if (!(button instanceof HTMLElement)) {
    fireClick(row);
    await sleep(500);
    button =
      row.querySelector(".download,[title='下载']") ||
      [...row.querySelectorAll("div,span,a,button")].find(
        (item) =>
          item instanceof HTMLElement &&
          isVisible(item) &&
          !isIgnoredClientContainer(item) &&
          (normalizedText(item) === "下载" || item.getAttribute("title") === "下载"),
      );
  }

  if (!(button instanceof HTMLElement)) {
    const checkbox = row.querySelector(".checkbox,.file-select,.checkbox-content,[class*=checkbox]");
    if (checkbox instanceof HTMLElement) {
      fireClick(checkbox);
      await sleep(500);
    }
    button = [...document.querySelectorAll(".downloadBtn,.download,[title='下载'],button,a,div,span")]
      .find((item) => {
        if (!(item instanceof HTMLElement) || !isVisible(item) || isIgnoredClientContainer(item)) return false;
        const text = normalizedText(item);
        const title = String(item.getAttribute("title") || "");
        const className = String(item.className || "");
        if (/disabled|is-disabled/.test(className)) return false;
        return className.includes("downloadBtn") || className === "download" || text === "下载" || title === "下载";
      });
  }

  if (!(button instanceof HTMLElement)) {
    return { clicked: false, href: location.href, text: bodyText(), candidates: candidateNames(row) };
  }

  fireClick(button);
  await sleep(500);
  return { clicked: true, href: location.href, text: bodyText(), candidates: candidateNames(row) };
})()
`,
      30000,
      "客户端搜索并下载目录",
    );

    if (!result.clicked) {
      throw new Error(
        `没有在客户端搜索结果中精确命中并下载目录：${targetName}；候选=${result.candidates.join(" | ") || "无"}；url=${result.href}；页面=${compactText(result.text)}`,
      );
    }
  });
}

async function confirmDownloadSetting(port: number, downloadDir?: string) {
  const settingTarget = await waitForTarget(
    port,
    (target) => target.url.includes("#/downloadingSetting"),
    20000,
  );

  return withPage(settingTarget, async (page) => {
    let rect: Rect | undefined;
    let downloadRoot: string | undefined;
    let downloadDirApplied = false;

    for (let attempt = 0; attempt < DOWNLOAD_SETTING_MAX_ATTEMPTS; attempt++) {
      const state = await page.evaluate<{
        rect?: Rect;
        text: string;
        downloadDirApplied: boolean;
      }>(`
(async () => {
  const desiredDownloadDir = ${JSON.stringify(downloadDir ?? "")};
  let downloadDirApplied = false;
  const setValue = (input, value) => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };

  if (desiredDownloadDir) {
    const inputs = [...document.querySelectorAll("input")];
    const pathInput = inputs.find((input) => {
      const value = String(input.value || input.getAttribute("value") || "");
      const placeholder = String(input.getAttribute("placeholder") || "");
      const aria = String(input.getAttribute("aria-label") || "");
      const containerText = String(input.closest("div,section,form")?.textContent || "");
      return /[a-zA-Z]:\\\\/.test(value) ||
        value.includes("\\\\") ||
        /下载|路径|存储|保存|目录|download|path/i.test(placeholder + aria + containerText);
    });

    if (pathInput instanceof HTMLInputElement) {
      pathInput.focus();
      setValue(pathInput, desiredDownloadDir);
      downloadDirApplied = pathInput.value === desiredDownloadDir;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  const button = document.querySelector(".down-btn");
  const rect = button instanceof HTMLElement ? button.getBoundingClientRect() : undefined;
  return {
    text: document.body ? document.body.innerText : "",
    rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : undefined,
    downloadDirApplied,
  };
})()
`, 60_000, "确认下载路径");
      downloadRoot = parseDownloadRoot(state.text) ?? downloadRoot;
      downloadDirApplied = state.downloadDirApplied || downloadDirApplied;
      rect = state.rect ?? rect;
      if (rect) break;
      await sleep(100);
    }

    if (!rect) throw new Error("没有找到确认下载按钮");
    const resolvedDownloadRoot = downloadDirApplied ? downloadDir : (downloadRoot ?? downloadDir);
    log(resolvedDownloadRoot ? `确认下载路径：${resolvedDownloadRoot}` : "确认下载路径");
    await page.clickPoint(rect.x + rect.width / 2, rect.y + rect.height / 2, true);
    return resolvedDownloadRoot;
  });
}

function parseDownloadRoot(text: string) {
  const line = text.split(/\r?\n/).find((item) => item.includes("下载到"));
  return line?.replace(/^.*下载到[:：]\s*/, "").trim();
}

type SavedDownloadTask = {
  targetName: string;
  savedPath: string;
  fsId: number | string;
  isDirectory?: boolean;
  size?: number;
  downloadRoot?: string;
};

async function openClientTransfers(port: number) {
  const [target] = nativeCoreTargets(port, await getTargets(port));
  if (!target) return;

  await withPage(target, (page) =>
    page
      .evaluate(`(() => { location.hash = "/downloading"; return location.href; })()`, 5000)
      .catch(() => undefined),
  );
}

function parseTaskNumber(value: string | undefined) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export async function getBaiduNetdiskDownloadTaskStatus(options: {
  port?: number;
  targetName: string;
  expectedDownloadRoot?: string;
  targetNames?: string[];
}): Promise<BaiduNetdiskDownloadTaskStatus> {
  const port = options.port ?? 9337;
  const targetName = options.targetName.trim();

  if (!targetName) {
    throw new Error("targetName is required.");
  }

  const nativeTask = await getNativeDownloadTask(port, targetName, "", options.expectedDownloadRoot, options.targetNames, true);
  if (!nativeTask) throw new Error("客户端下载任务列表暂不可用");
  const matched = nativeTask.matched;
  const size = parseTaskNumber(matched?.size);
  const finishSize = parseTaskNumber(matched?.finishSize);
  const status = nativeTask.historyOnly ? "客户端历史记录（本地待核验）" : matched?.status;

  return {
    found: Boolean(matched) && !nativeTask.historyOnly,
    name: matched?.name || targetName,
    localPath: matched?.localPath,
    status,
    size,
    finishSize,
    rate: matched?.rate,
    completed: matched?.completed === true,
    tasks: nativeTask?.tasks ?? [],
  };
}

export async function controlBaiduNetdiskDownloadTask(options: {
  port?: number;
  targetName: string;
  action: "pause" | "resume" | "delete";
  expectedDownloadRoot?: string;
  matchAllInDownloadRoot?: boolean;
  assertCurrent?: () => void;
  commandTimeoutMs?: number;
}) {
  // Validate destructive scope before connecting to the client.
  selectNativeTasksForControl([], options);
  const port = options.port ?? 9337;
  const expression = `(async () => {
    const options = ${JSON.stringify(options)};
    const read = async () => {
      const payload = await ${baiduNativeTaskSnapshotExpression("tasks")};
      const list = (${decodeNativeDownloadTasks.toString()})(payload);
      if (Number(payload?.count) > list.length) throw new Error("客户端下载任务列表未完整返回，已停止任务操作");
      return list;
    };
    const list = await read();
    const tasks = (${selectNativeTasksForControl.toString()})(list, options);
    if (!tasks.length) {
      if (options.matchAllInDownloadRoot) return true;
      throw new Error("未找到匹配下载目录的下载任务");
    }
    const d = require("@electron/remote").app.$downloader;
    await (${invokeNativeTaskControl.toString()})(d, options.action, tasks);
    if (options.action === "delete") await (${confirmNativeTasksDeleted.toString()})(tasks.map(task => task.id), {
      read,
      wait: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
    });
    return true;
  })()`;
  return runNativeTaskOperationExclusive(port, async () => {
    options.assertCurrent?.();
    const [target] = nativeCoreTargets(port, await getTargets(port));
    if (!target) throw new Error("百度网盘 CDP 页面不可用");
    return withPage(target, (page) => {
      options.assertCurrent?.();
      return page.evaluate(expression, options.commandTimeoutMs ?? 60_000, "控制网盘下载任务");
    });
  });
}

type NativeDownloadSubmission = {
  submitted: boolean;
  alreadyPresent?: boolean;
  error?: string;
};

export async function submitNativeDownloadTask(
  port: number,
  task: SavedDownloadTask,
): Promise<NativeDownloadSubmission> {
  if (!task.downloadRoot) {
    return { submitted: false, error: "缺少本地下载目录" };
  }

  const failures: string[] = [];
  const retryDelays = [0, 500, 1500];
  for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
    if (retryDelays[attempt] > 0) await sleep(retryDelays[attempt]);

    let existing;
    try {
      existing = await getNativeDownloadTask(port, task.targetName, task.savedPath, task.downloadRoot);
      if (!existing) throw new Error("客户端下载任务列表暂不可用");
    } catch (error) {
      // A failed inspection is not evidence of absence. Submitting again here
      // could create duplicate tasks during a busy native-client interval.
      failures.push(`第${attempt + 1}次：${errorMessage(error)}`);
      continue;
    }
    if (existing?.matched) {
      log(`客户端内部下载任务已存在：${task.targetName}`);
      // An expired API attempt can leave its native transfer paused. Reusing its
      // ID alone must not turn the replacement workflow into an endless wait.
      if (!existing.matched.completed) {
        await controlBaiduNetdiskDownloadTask({
          port, targetName: task.targetName, action: "resume", expectedDownloadRoot: task.downloadRoot,
        });
      }
      return { submitted: true, alreadyPresent: true };
    }

    const [target] = nativeCoreTargets(port, await getTargets(port));
    if (!target) {
      failures.push(`第${attempt + 1}次：百度客户端核心页面暂不可用`);
      continue;
    }

    const result = await withPage(target, (page) =>
      page
        .evaluate<{ ok: boolean; ret?: number | string; error?: string }>(
        `
(() => {
  try {
    const app = require("@electron/remote").app;
    const file = {
      md5: "",
      size: ${JSON.stringify(task.size ?? 0)},
      server_path: ${JSON.stringify(task.savedPath)},
      path: ${JSON.stringify(task.savedPath)},
      is_dir: ${JSON.stringify(task.isDirectory === false ? 0 : 1)},
      fs_id: ${JSON.stringify(task.fsId)},
      local_path: ${JSON.stringify(task.downloadRoot)},
    };
    const ret = app.$downloader.addDownloadTask([file], "self", true, "0");
    return { ok: true, ret };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
})()
`,
          10000,
        )
        .catch((error) => ({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })),
    );

    if (task.isDirectory === false || !result.ok) {
      // Even an exception can occur after native acceptance. Only resubmit
      // after successful reads confirm absence AND local content is incomplete.
      let confirmed: boolean;
      try {
        confirmed = await confirmSingleFileDownload({
          wait: async () => { await sleep(500); },
          inspect: async () => {
            const state = await getNativeDownloadTask(port, task.targetName, task.savedPath, task.downloadRoot);
            if (!state) throw new Error("客户端下载任务列表暂不可用");
            return Boolean(state.matched);
          },
          localComplete: async () => task.isDirectory === false && Boolean(task.size) && (await selectIncompleteEpisodeDownloads([
            { name: task.targetName, size: task.size },
          ], task.downloadRoot!)).length === 0,
        });
      } catch (error) {
        return { submitted: false, error: `下载提交结果尚未确认：${errorMessage(error)}` };
      }
      if (!confirmed) {
        failures.push(`第${attempt + 1}次：原生队列未接受下载任务 ${task.targetName}${result.error ? `；${result.error}` : ""}`);
        continue;
      }
    }
    log(`客户端内部下载任务已提交：${task.targetName}`);
    return { submitted: true };
  }

  const error = failures.join("；") || "unknown";
  log(`客户端内部下载任务提交失败：${task.targetName}；${error}`);
  return { submitted: false, error };
}

async function waitForDownloadSubmitted(port: number, task?: SavedDownloadTask) {
  const started = Date.now();
  while (Date.now() - started < 15000) {
    const targets = await getTargets(port);
    if (!targets.some((target) => target.url.includes("#/downloadingSetting"))) {
      if (!task?.targetName) {
        log("下载任务已提交");
        return;
      }

      log(`下载设置窗口已关闭，等待进入传输列表：${task.targetName}`);
      await openClientTransfers(port);
      const verifyStarted = Date.now();
      let lastLog = 0;
      let nativeSubmitted = false;
      while (Date.now() - verifyStarted < 90000) {
        if (await isPresentInClientTransfers(port, task.targetName)) {
          log("下载任务已提交");
          return;
        }
        if (!nativeSubmitted && Date.now() - verifyStarted > 5000) {
          nativeSubmitted = (await submitNativeDownloadTask(port, task)).submitted;
          if (nativeSubmitted) await openClientTransfers(port);
        }
        if (Date.now() - lastLog > 10000) {
          log(`仍在等待客户端创建传输任务：${task.targetName}`);
          lastLog = Date.now();
        }
        await sleep(500);
      }

      throw new Error(`下载设置窗口已关闭，但 ${task.targetName} 没有进入客户端传输列表`);
    }
    await sleep(500);
  }

  throw new Error("已点击确认下载，但下载设置窗口没有关闭");
}

async function isPresentInClientTransfers(port: number, targetName: string) {
  const nativeTask = await getNativeDownloadTask(port, targetName).catch(() => undefined);
  if (nativeTask?.matched) return true;

  const targets = await getTargets(port);
  const transferTargets = targets.filter(
    (target) =>
      target.webSocketDebuggerUrl &&
      target.url.includes("core.asar") &&
      target.url.includes("#/downloading"),
  );

  for (const transferTarget of transferTargets) {
    const text = await withPage(transferTarget, (page) =>
      page.evaluate<boolean>(
        `
(() => {
  const wanted = ${JSON.stringify(targetName)};
  if (!location.href.includes("#/downloading")) return false;

  const bodyText = () => (document.body ? document.body.innerText : "");
  const normalizedText = (item) =>
    String(item?.innerText || item?.textContent || item?.getAttribute?.("title") || "")
      .replace(/\\s+/g, " ")
      .trim();
  const isVisible = (item) => {
    if (!(item instanceof HTMLElement)) return false;
    const rect = item.getBoundingClientRect();
    const style = getComputedStyle(item);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const transferSignal =
    /已暂停|正在下载|等待中|暂停|排队|\\d+(?:\\.\\d+)?\\s*(?:B|KB|MB|GB)\\s*\\/\\s*\\d+(?:\\.\\d+)?\\s*(?:B|KB|MB|GB)|\\d+%|(?:B|KB|MB|GB)\\/S/i;

  const pageText = bodyText();
  if (!/下载中|全部暂停|全部开始/.test(pageText)) return false;
  if (/暂无正在下载的文件/.test(pageText) && !pageText.includes("文件 已全部加载，共")) return false;

  const transferStart = pageText.indexOf("文件 已全部加载，共");
  const transferText = transferStart >= 0 ? pageText.slice(transferStart) : "";
  if (!transferText) return false;

  const rows = [
    ...document.querySelectorAll(".main-content .content .itemWrap,.main-content .content tr.u-table__row,.main-content .content dd,[class*=transfer-list] .itemWrap,[class*=transfer] tr.u-table__row"),
  ];
  if (
    rows.some((row) => {
      if (!(row instanceof HTMLElement) || !isVisible(row)) return false;
      const filename = row.querySelector(".filename,[title]");
      const exactName =
        filename instanceof HTMLElement
          ? String(filename.getAttribute("title") || normalizedText(filename)).trim()
          : "";
      const text = normalizedText(row);
      return exactName === wanted && transferSignal.test(text);
    })
  ) {
    return true;
  }

  const lines = transferText
    .split(/\\r?\\n/)
    .map((line) => line.replace(/\\s+/g, " ").trim())
    .filter(Boolean);
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] !== wanted) continue;
    const windowText = lines.slice(index, index + 6).join(" ");
    if (transferSignal.test(windowText)) return true;
  }

  return false;
})()
`,
        10000,
      ),
    ).catch(() => false);
    if (text) return true;
  }

  return false;
}

async function countLocalOwnershipImages(root: string) {
  let count = 0;
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) queue.push(path.join(current, entry.name));
      else if (entry.isFile() && /\.(?:png|jpe?g|bmp|webp)$/i.test(entry.name)) count += 1;
    }
  }
  return count;
}

async function hasExpectedPosterFiles(root: string, files: Array<{name: string; size?: number}>) {
  if (!files.length) return false;
  for (const file of files) {
    if (!file.size || path.basename(file.name) !== file.name) return false;
    const info = await stat(path.join(root, file.name)).catch(() => undefined);
    if (!info?.isFile() || info.size !== file.size) return false;
  }
  return true;
}

export function inspectContiguousEpisodeIndexes(
  indexes: number[],
  duplicateIndexes: number[] = [],
) {
  const normalizedIndexes = [...new Set(indexes)]
    .filter((value) => Number.isInteger(value) && value > 0)
    .sort((left, right) => left - right);
  const episodeCount = normalizedIndexes[normalizedIndexes.length - 1] ?? 0;
  const expectedIndexes = Array.from({ length: episodeCount }, (_, index) => index + 1);
  const missingIndexes = expectedIndexes.filter((index) => !normalizedIndexes.includes(index));
  const normalizedDuplicateIndexes = [...new Set(duplicateIndexes)]
    .filter((value) => Number.isInteger(value) && value > 0)
    .sort((left, right) => left - right);
  return {
    episodeCount,
    indexes: normalizedIndexes,
    missingIndexes,
    duplicateIndexes: normalizedDuplicateIndexes,
    valid:
      episodeCount > 0
      && missingIndexes.length === 0
      && normalizedDuplicateIndexes.length === 0,
  };
}

export function selectLeadingEpisodeFiles<
  T extends { index: number },
>(files: T[], episodeDownloadLimit?: number, episodeDownloadNumbers?: number[]): T[] {
  if (episodeDownloadNumbers !== undefined) {
    if (episodeDownloadLimit !== undefined || !episodeDownloadNumbers.length
      || new Set(episodeDownloadNumbers).size !== episodeDownloadNumbers.length
      || episodeDownloadNumbers.some(index => !Number.isSafeInteger(index) || index < 1))
      throw new Error("按集下载的集号无效");
    return files.filter(file => episodeDownloadNumbers.includes(file.index));
  }
  if (episodeDownloadLimit === undefined) return files;
  const limit = Number(episodeDownloadLimit);
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error("仅下载前 X 集的集数必须是正整数");
  }
  return files.filter((file) => file.index >= 1 && file.index <= limit);
}

async function submitSavedDownload(
  port: number,
  shareTarget: CdpTarget,
  share: ShareInfo,
  downloadDir?: string,
  expectedEpisodeCount?: number,
  episodeDownloadLimit?: number,
  expectedOwnershipCounts?: BaiduNetdiskShareDownloadOptions["expectedOwnershipCounts"],
  expectedOwnershipFiles?: number,
  expectedPosterImages?: number,
  expectedAiProductionProofFiles?: number,
  expectedMetadataTextFiles?: number,
  downloadEpisodeVideos = true,
  inferEpisodeCount = false,
  downloadAssetMaterials = true,
  requireAllDiscoveredAssets = false,
  saveOptions: SaveShareOptions = {},
  onTemporaryTransferCreated?: BaiduNetdiskShareDownloadOptions["onTemporaryTransferCreated"],
  selectEpisodeFiles?: BaiduNetdiskShareDownloadOptions["selectEpisodeFiles"],
  signal?: AbortSignal,
  episodeDownloadNumbers?: number[],
  discoverProofs?: BaiduNetdiskShareDownloadOptions["discoverProofs"],
  localEpisodeIndexes?: number[],
) {
  signal?.throwIfAborted();
  const saved = await saveShareToOwnNetdisk(
    shareTarget,
    share,
    { ...saveOptions, expectedEpisodeCount, discoverProductionProofs: Boolean(discoverProofs) },
    onTemporaryTransferCreated,
  );
  if (saved.temporaryTransfer) {
    await onTemporaryTransferCreated?.(saved.temporaryTransfer);
  }
  signal?.throwIfAborted();
  log(
    saved.shareStructure === "wrapped"
      ? "分享结构：最外层为剧名目录，直接转存或复用该目录"
      : "分享结构：最外层为素材目录，使用剧名目录归档并增量转存",
  );
  log(
    saved.alreadySaved && saved.locateSource === "existing-content-match"
      ? `已校验并复用网盘现有目录：${saved.resourceRootPath}，无需补传`
      : saved.alreadySaved
        ? `网盘中已存在目录：${saved.resourceRootPath} (${saved.locateSource})`
      : saved.locateSource.startsWith("existing")
        ? `已复用并补齐网盘目录：${saved.resourceRootPath}，新增=${saved.transferredItemCount} (${saved.locateSource})`
        : `已保存到网盘：${saved.resourceRootPath}，新增=${saved.transferredItemCount} (${saved.locateSource})`,
  );

  const videoTargetName = saved.fileName || share.name;
  const targetName = downloadEpisodeVideos
    ? videoTargetName
    : saved.resourceRootName || share.name;
  log(
    downloadEpisodeVideos
      ? `选中视频目录：${saved.savedPath}，名称=${videoTargetName}`
      : `素材-only 模式：跳过视频目录下载，资源目录=${saved.resourceRootPath}`,
  );
  let remoteVideos = saved.remoteVideos;
  const remoteOwnership = saved.remoteOwnership;
  const remotePosters: BaiduNetdiskRemotePosterListing = downloadAssetMaterials && (expectedPosterImages !== 0 || requireAllDiscoveredAssets)
    ? saved.remotePosters : { files: [], roots: [] };
  const remoteAiProductionProofs = saved.remoteAiProductionProofs;
  const remoteMetadata = saved.remoteMetadata;
  const ambiguousCandidates = [
    ...remoteVideos.files,
    ...(remoteVideos.ignoredIdenticalAliases ?? []).map((file) => ({
      index: file.index,
      name: file.name,
      path: file.path,
      contentHash: file.contentHash,
      size: file.size,
    })),
    ...(remoteVideos.unmatchedVideoFiles ?? []).map((file) => ({
      index: undefined,
      name: file.name,
      path: file.path,
      contentHash: file.contentHash,
      size: file.size,
    })),
  ].filter((file, index, files) => files.findIndex((item) => item.path === file.path) === index);
  if (downloadEpisodeVideos && selectEpisodeFiles && ambiguousCandidates.length > 0) {
    try {
      const candidates = ambiguousCandidates.map((file, index) => ({ ...file, id: index + 1 }));
      const preliminaryIndexes = remoteVideos.files.map((file) => file.index);
      const preliminaryUniqueIndexes = [...new Set(preliminaryIndexes)].sort((left, right) => left - right);
      const preliminaryCount = preliminaryUniqueIndexes[preliminaryUniqueIndexes.length - 1] ?? 0;
      const preliminarySequenceIsComplete =
        preliminaryCount > 0
        && remoteVideos.duplicateIndexes.length === 0
        && preliminaryUniqueIndexes.length === preliminaryCount
        && preliminaryUniqueIndexes.every((index, position) => index === position + 1);
      const aiExpectedEpisodeCount = expectedEpisodeCount
        ?? (preliminarySequenceIsComplete ? preliminaryCount : undefined);
      const selections = await selectEpisodeFiles({
        resourceName: share.name,
        expectedEpisodeCount: aiExpectedEpisodeCount,
        candidates,
      });
      const selected = validateRemoteEpisodePathSelection(
        ambiguousCandidates,
        selections,
        aiExpectedEpisodeCount,
      );
      if (!selected) throw new Error("AI 返回的剧集文件不是一套完整连续分集");
      remoteVideos = {
        ...remoteVideos,
        files: selected,
        duplicateIndexes: [],
        aiSelectionApplied: true,
      };
      log(`AI 已从${ambiguousCandidates.length}个候选视频中选出${selected.length}个连续短剧分集`);
    } catch (error) {
      warn(
        `AI 文件名归类未通过校验，改用集数、大小和内容指纹规则：${errorMessage(error)}`,
      );
    }
  }
  const remoteIndexes = [...new Set(remoteVideos.files.map((file) => file.index))].sort(
    (left, right) => left - right,
  );
  const formatNumberRanges = (values: number[]) => {
    const sorted = [...new Set(values)].sort((left, right) => left - right);
    if (sorted.length <= 0) return "无";

    const ranges: string[] = [];
    let start = sorted[0];
    let previous = sorted[0];
    for (const value of sorted.slice(1)) {
      if (value === previous + 1) {
        previous = value;
        continue;
      }
      ranges.push(start === previous ? String(start) : `${start}-${previous}`);
      start = value;
      previous = value;
    }
    ranges.push(start === previous ? String(start) : `${start}-${previous}`);
    return ranges.join(", ");
  };
  const formatNameSample = (names: string[], limit = 5) => {
    if (names.length <= 0) return "无";
    const sample = names.slice(0, limit).join(" | ");
    const suffix = names.length > limit ? ` | ...另${names.length - limit}项` : "";
    return sample + suffix;
  };
  log(
    `网盘目录视频清单：匹配=${remoteVideos.files.length}个，集数=${formatNumberRanges(remoteIndexes)}，` +
      `全部视频=${remoteVideos.allVideoFiles.length}个`,
  );
  if (remoteVideos.ignoredIdenticalAliases?.length) {
    log(
      `${remoteVideos.aiSelectionApplied ? "AI 归类前检测到" : "已自动忽略"}` +
        `${remoteVideos.ignoredIdenticalAliases.length}个同集同大小的改名副本：` +
        formatNameSample(
          remoteVideos.ignoredIdenticalAliases.map((file) => `${file.index}:${file.name}`),
        ),
    );
  }
  logRemoteVideoScanDetails(remoteVideos);
  if (remoteVideos.unmatchedVideoFiles?.length) {
    log(
      `网盘未匹配集数视频：` +
        remoteVideos.unmatchedVideoFiles
          .slice(0, 10)
          .map((file) => file.name)
          .join(" | ") +
        (remoteVideos.unmatchedVideoFiles.length > 10
          ? ` | ...另${remoteVideos.unmatchedVideoFiles.length - 10}项`
          : ""),
    );
  }
  if (remoteVideos.files.length > 0) {
    log(
      `网盘匹配摘要：数量=${remoteVideos.files.length}，集数=${formatNumberRanges(remoteIndexes)}，` +
        `文件名=${formatNameSample(remoteVideos.files.map((file) => `${file.index}:${file.name}`))}`,
    );
  }
  let inferredEpisodeCount: number | undefined;
  if (inferEpisodeCount) {
    const inspection = inspectContiguousEpisodeIndexes(
      remoteIndexes,
      remoteVideos.duplicateIndexes,
    );
    if (inspection.episodeCount <= 0) {
      throw new RemoteMaterialValidationError({
        material: "episode",
        expected: 1,
        actual: 0,
        message:
          `百度网盘没有识别到可上传的剧集视频：${targetName}。` +
          `请使用“第1集.mp4”“剧名-第1集.mov”或“1.mov”等包含集数的文件名`,
      });
    }
    inferredEpisodeCount = inspection.episodeCount;
    const missingIndexes = inspection.missingIndexes;
    remoteVideos.missingIndexes = missingIndexes;
    if (!inspection.valid) {
      if (remoteVideos.duplicateIndexes.length > 0 && !saveOptions.isolatedRoot) {
        log(
          `检测到复用网盘目录存在重复剧集：${formatNumberRanges(remoteVideos.duplicateIndexes)}，` +
            "改用干净的分享专属中转目录重新转存",
        );
        return submitSavedDownload(
          port,
          shareTarget,
          share,
          downloadDir,
          expectedEpisodeCount,
          episodeDownloadLimit,
          expectedOwnershipCounts,
          expectedOwnershipFiles,
          expectedPosterImages,
          expectedAiProductionProofFiles,
          expectedMetadataTextFiles,
          downloadEpisodeVideos,
          inferEpisodeCount,
          downloadAssetMaterials,
          requireAllDiscoveredAssets,
          { isolatedRoot: true, isolatedRootUnique: true },
          onTemporaryTransferCreated,
          selectEpisodeFiles,
          signal,
          episodeDownloadNumbers,
          discoverProofs,
          localEpisodeIndexes,
        );
      }
      const problemParts = [
        missingIndexes.length > 0 ? `缺失=${formatNumberRanges(missingIndexes)}` : "",
        remoteVideos.duplicateIndexes.length > 0
          ? `重复=${formatNumberRanges(remoteVideos.duplicateIndexes)}`
          : "",
      ].filter(Boolean);
      throw new RemoteMaterialValidationError({
        material: "episode",
        expected: inferredEpisodeCount,
        actual: remoteVideos.files.length,
        message: `百度网盘剧集不连续：${targetName}。` +
          `系统识别为1-${inferredEpisodeCount}共${inferredEpisodeCount}集，` +
          `实际${formatNumberRanges(remoteIndexes)}共${remoteVideos.files.length}个文件。` +
          `问题：${problemParts.join("；")}`,
      });
    }
    log(`已自动识别总集数：${inferredEpisodeCount}集，1-${inferredEpisodeCount}连续完整`);
  } else if (expectedEpisodeCount !== undefined && episodeDownloadNumbers === undefined) {
    const expectedCount = Number(expectedEpisodeCount);
    const expectedIndexes =
      Number.isInteger(expectedCount) && expectedCount > 0
        ? Array.from({ length: expectedCount }, (_, index) => index + 1)
        : [];
    const missingIndexes = expectedIndexes.filter((index) => !remoteIndexes.includes(index));
    const unexpectedIndexes = remoteIndexes.filter((index) => !expectedIndexes.includes(index));
    remoteVideos.missingIndexes = missingIndexes;
    if (
      expectedIndexes.length <= 0 ||
      remoteIndexes.length !== expectedIndexes.length ||
      missingIndexes.length > 0 ||
      remoteVideos.duplicateIndexes.length > 0
    ) {
      if (remoteVideos.duplicateIndexes.length > 0 && !saveOptions.isolatedRoot) {
        log(
          `检测到复用网盘目录存在重复剧集：${formatNumberRanges(remoteVideos.duplicateIndexes)}，` +
            "改用干净的分享专属中转目录重新转存",
        );
        return submitSavedDownload(
          port,
          shareTarget,
          share,
          downloadDir,
          expectedEpisodeCount,
          episodeDownloadLimit,
          expectedOwnershipCounts,
          expectedOwnershipFiles,
          expectedPosterImages,
          expectedAiProductionProofFiles,
          expectedMetadataTextFiles,
          downloadEpisodeVideos,
          inferEpisodeCount,
          downloadAssetMaterials,
          requireAllDiscoveredAssets,
          { isolatedRoot: true, isolatedRootUnique: true },
          onTemporaryTransferCreated,
          selectEpisodeFiles,
          signal,
          episodeDownloadNumbers,
          discoverProofs,
          localEpisodeIndexes,
        );
      }
      const problemParts = [
        missingIndexes.length > 0 ? `缺失=${formatNumberRanges(missingIndexes)}` : "",
        unexpectedIndexes.length > 0 ? `超出=${formatNumberRanges(unexpectedIndexes)}` : "",
        remoteVideos.duplicateIndexes.length > 0
          ? `重复=${formatNumberRanges(remoteVideos.duplicateIndexes)}`
          : "",
      ].filter(Boolean);
      throw new RemoteMaterialValidationError({
        material: "episode",
        expected: expectedIndexes.length,
        actual: remoteVideos.files.length,
        message: `百度网盘剧集视频数量不正确：${targetName}。` +
          `期望1-${expectedEpisodeCount}共${expectedIndexes.length}集，` +
          `实际${formatNumberRanges(remoteIndexes)}共${remoteVideos.files.length}集。` +
          (problemParts.length > 0 ? `问题：${problemParts.join("；")}` : ""),
      });
    }
  }
  if (downloadEpisodeVideos && episodeDownloadNumbers !== undefined) {
    if (!episodeDownloadNumbers.length || new Set(episodeDownloadNumbers).size !== episodeDownloadNumbers.length
      || episodeDownloadLimit !== undefined || episodeDownloadNumbers.some(index => !Number.isSafeInteger(index) || index < 1
        || (expectedEpisodeCount !== undefined && index > expectedEpisodeCount)))
      throw new Error("按集下载的集号无效");
    const selected = selectLeadingEpisodeFiles(remoteVideos.files, undefined, episodeDownloadNumbers);
    const missing = episodeDownloadNumbers.filter(index => !selected.some(file => file.index === index));
    const duplicates = remoteVideos.duplicateIndexes.filter(index => episodeDownloadNumbers.includes(index));
    if (missing.length || duplicates.length || selected.length !== episodeDownloadNumbers.length) throw new Error(`按集补传素材不完整：缺失集号=${missing.join(',') || '无'}；重复集号=${duplicates.join(',') || '无'}`);
    remoteVideos = { ...remoteVideos, files: selected, duplicateIndexes: duplicates };
    log(`仅下载补传集号：${episodeDownloadNumbers.join('、')}，共${selected.length}集`);
  }
  // Validate the complete source before reducing it to this download's range.
  // Otherwise a 50-episode source limited to 30 falsely reports episodes 31-50 missing.
  if (downloadEpisodeVideos && episodeDownloadLimit !== undefined) {
    const limit = Number(episodeDownloadLimit);
    remoteVideos = {
      ...remoteVideos,
      files: selectLeadingEpisodeFiles(remoteVideos.files, limit),
      duplicateIndexes: remoteVideos.duplicateIndexes.filter((index) => index <= limit),
    };
    log(`已启用按集下载：仅下载前${remoteVideos.files.length}集，其他剧集不会提交到本地下载队列`);
  }
  if (downloadEpisodeVideos) assertDistinctBaiduEpisodeContent(remoteVideos.files);
  const { reusedIndexes: reusedEpisodeIndexes, missingEpisodes } =
    partitionLocalEpisodes(downloadEpisodeVideos ? remoteVideos.files : [], localEpisodeIndexes);
  if (reusedEpisodeIndexes.length) {
    log(`复用素材目录中的 ${reusedEpisodeIndexes.length} 集正片，还需准备 ${missingEpisodes.length} 集`);
    if (!missingEpisodes.length) downloadEpisodeVideos = false;
  }
  const requiredJianyingImages = Math.max(
    0,
    expectedOwnershipCounts?.minimumJianyingImages ?? 0,
  );
  const requiredOwnershipImages = Math.max(
    0,
    expectedOwnershipCounts?.minimumImages ?? 0,
    requiredJianyingImages,
  );
  log(`网盘权属材料清单：图片=${remoteOwnership.files.length}/${requiredOwnershipImages}`);
  const namedJianyingProofs = remoteOwnership.files.filter((file) => file.proofKind === "jianying").length;
  const namedJuchuangProofs = remoteOwnership.files.filter((file) => file.proofKind === "juchuang").length;
  const unnamedOwnershipProofs = remoteOwnership.files.length - namedJianyingProofs - namedJuchuangProofs;
  log(
    `网盘权属文件名识别：剪映=${namedJianyingProofs}，剧创=${namedJuchuangProofs}，` +
      `需图片识别=${unnamedOwnershipProofs}`,
  );
  if (remoteOwnership.files.length < requiredOwnershipImages) {
    throw new RemoteMaterialValidationError({
      material: "ownership-images",
      expected: requiredOwnershipImages,
      actual: remoteOwnership.files.length,
      message: `百度网盘权属材料数量不足。` +
        `至少需要${requiredOwnershipImages}张图片，实际找到${remoteOwnership.files.length}张。` +
        `请在分享资源中添加“权属”或“工程”目录及对应图片`,
    });
  }
  const requiredOwnershipFiles = Math.max(0, expectedOwnershipFiles ?? 0);
  log(`网盘权属材料清单：文件=${remoteOwnership.allFiles.length}/${requiredOwnershipFiles}`);
  if (remoteOwnership.allFiles.length < requiredOwnershipFiles) {
    throw new RemoteMaterialValidationError({
      material: "ownership-files",
      expected: requiredOwnershipFiles,
      actual: remoteOwnership.allFiles.length,
      message: `百度网盘权属文件数量不足。` +
        `至少需要${requiredOwnershipFiles}个 JPG、PNG 或 PDF，实际找到${remoteOwnership.allFiles.length}个。` +
        `请在分享资源中添加独立的“权属”“工程”“资质”或“版权”目录`,
    });
  }
  const requiredPosterImages = Math.max(0, expectedPosterImages ?? 0);
  log(`网盘海报封面清单：图片=${remotePosters.files.length}/${requiredPosterImages}`);
  for (const file of remotePosters.files) log(`封面${remotePosters.selection ? "待校验候选" : "来源"}：${file.path}`);
  if (remotePosters.selection) log(`发现${remotePosters.files.length}张封面候选，下载后核对海报内容和剧名`);
  if (remotePosters.files.length < requiredPosterImages) {
    throw new RemoteMaterialValidationError({
      material: "poster",
      expected: requiredPosterImages,
      actual: remotePosters.files.length,
      message: `百度网盘海报封面数量不足。` +
        `至少需要${requiredPosterImages}张图片，实际找到${remotePosters.files.length}张。` +
        `请在分享资源中添加“海报”或“封面”目录及对应图片`,
    });
  }
  const requiredAiProductionProofFiles = Math.max(0, expectedAiProductionProofFiles ?? 0);
  log(`网盘AI制作证明清单：文件=${remoteAiProductionProofs.files.length}/${requiredAiProductionProofFiles}`);
  if (remoteAiProductionProofs.files.length < requiredAiProductionProofFiles) {
    throw new RemoteMaterialValidationError({
      material: "ai-production-proof",
      expected: requiredAiProductionProofFiles,
      actual: remoteAiProductionProofs.files.length,
      message: `百度网盘AI制作证明数量不足。` +
        `至少需要${requiredAiProductionProofFiles}个文件，实际找到${remoteAiProductionProofs.files.length}个。` +
        `请在分享资源中添加文件名或目录名包含“AI制作证明”的图片/PDF`,
    });
  }
  const requiredMetadataTextFiles = Math.max(0, expectedMetadataTextFiles ?? 0);
  log(`网盘剧情资料清单：文本=${remoteMetadata.textFiles.length}/${requiredMetadataTextFiles}，全部文件=${remoteMetadata.files.length}`);
  if (remoteMetadata.textFiles.length < requiredMetadataTextFiles) {
    throw new RemoteMaterialValidationError({
      material: "metadata-text",
      expected: requiredMetadataTextFiles,
      actual: remoteMetadata.textFiles.length,
      message: `百度网盘剧情资料数量不足。` +
        `至少需要${requiredMetadataTextFiles}个 TXT、MD、DOC 或 DOCX 文件，实际找到${remoteMetadata.textFiles.length}个。` +
        `请将简介与角色资料文件放入分享目录`,
    });
  }
  // Keep the large video download scoped to the selected episode directory. Every matched
  // ownership root is submitted separately as a complete directory below.
  const downloadTargetName = targetName;
  const task = {
    targetName: videoTargetName,
    savedPath: saved.savedPath,
    fsId: saved.fsId,
    downloadRoot: downloadDir,
  };
  signal?.throwIfAborted();
  let downloadRoot = downloadDir;
  const episodeDirectory = downloadDir && path.join(downloadDir, downloadTargetName);
  const pendingEpisodes = downloadEpisodeVideos && episodeDirectory
    ? await selectIncompleteEpisodeDownloads(missingEpisodes, episodeDirectory, signal) : missingEpisodes;
  const limitedEpisodeDownload = downloadEpisodeVideos && (episodeDownloadLimit !== undefined || episodeDownloadNumbers !== undefined
    || pendingEpisodes.some(file => path.posix.dirname(file.path) !== saved.savedPath)
    || reusedEpisodeIndexes.length > 0 || pendingEpisodes.length < missingEpisodes.length);
  let videoSubmitted = true;
  if (limitedEpisodeDownload) {
    if (!episodeDirectory) throw new Error("按集下载缺少本地下载目录");
    const limitedDownloadRoot = episodeDirectory;
    await mkdir(limitedDownloadRoot, { recursive: true });
    for (const episode of pendingEpisodes) {
      signal?.throwIfAborted();
      if (!episode.fsId) {
        throw new Error(`第${episode.index}集缺少百度网盘文件 ID，无法执行按集下载`);
      }
      const submission = await submitNativeDownloadTask(port, {
        targetName: episode.name,
        savedPath: episode.path,
        fsId: episode.fsId,
        isDirectory: false,
        size: episode.size,
        downloadRoot: limitedDownloadRoot,
      });
      if (!submission.submitted) {
        throw new Error(
          `第${episode.index}集下载任务提交失败：${submission.error || "unknown"}`,
        );
      }
    }
    log(`${pendingEpisodes.length}集已逐集提交到百度网盘下载队列`);
  } else if (downloadEpisodeVideos) {
    const nativeSubmission = await submitNativeDownloadTask(port, task);
    videoSubmitted = nativeSubmission.submitted;
  }
  if (downloadEpisodeVideos && !limitedEpisodeDownload && videoSubmitted) {
    await openClientTransfers(port);
    const started = Date.now();
    while (Date.now() - started < 15000) {
      if (await isPresentInClientTransfers(port, videoTargetName)) {
        break;
      }
      await sleep(500);
    }
    if (!await isPresentInClientTransfers(port, videoTargetName)) {
      videoSubmitted = false;
      log(`客户端内部下载任务未出现在传输列表，回退界面下载：${videoTargetName}`);
    }
  }

  // Keep ownership images and PDFs together in their dedicated directory task.
  const ownershipTaskNames: string[] = [];
  const submittedAssetRoots = new Set<string>(
    downloadEpisodeVideos && !limitedEpisodeDownload && remoteVideos.rootPath
      ? [normalizeBaiduAssetPath(remoteVideos.rootPath)]
      : [],
  );
  const assetDownloadRoot = downloadDir
    ? resolveBaiduAssetDownloadRoot(downloadDir, saved.resourceRootName)
    : undefined;
  if (downloadAssetMaterials && assetDownloadRoot) {
    await mkdir(assetDownloadRoot, { recursive: true });
  }
  const assetRootIsCovered = (value: string) =>
    isBaiduAssetRootCovered(submittedAssetRoots, value);
  const markAssetRootSubmitted = (value: string) =>
    submittedAssetRoots.add(normalizeBaiduAssetPath(value));
  const assertDedicatedAssetRoot = (assetRoot: string, materialName: string) => {
    if (
      !downloadEpisodeVideos
      && remoteVideos.allVideoFiles.length > 0
      && normalizeBaiduAssetPath(assetRoot) === normalizeBaiduAssetPath(remoteVideos.rootPath)
    ) {
      throw new Error(
        `百度网盘${materialName}与正片视频混放在同一目录，素材-only 模式不会下载该目录。` +
          `请将${materialName}放入独立子目录后重试`,
      );
    }
  };
  const downloadOwnershipDirectories = shouldDownloadBaiduOwnershipDirectories({
    downloadAssetMaterials,
    requiredOwnershipImages,
    requiredOwnershipFiles,
    requireAllDiscoveredAssets: requireAllDiscoveredAssets || Boolean(discoverProofs),
  });
  if (!downloadOwnershipDirectories && remoteOwnership.roots.length > 0) {
    log(`当前平台不需要权属材料，跳过${remoteOwnership.roots.length}个已发现的权属目录下载`);
  }
  for (const ownershipRoot of downloadOwnershipDirectories ? remoteOwnership.roots : []) {
    if (!ownershipRoot.path || !ownershipRoot.fsId || assetRootIsCovered(ownershipRoot.path)) continue;
    assertDedicatedAssetRoot(ownershipRoot.path, "权属文件");
    const ownershipTaskName = ownershipRoot.path.split("/").filter(Boolean).pop() || "权属文件";
    const localOwnershipCandidates = downloadDir
      ? [
        path.join(downloadDir, saved.resourceRootName, ownershipTaskName),
        path.join(downloadDir, ownershipTaskName),
      ]
      : [];
    const localOwnershipImageCounts = await Promise.all(
      localOwnershipCandidates.map(countLocalOwnershipImages),
    );
    if (
      requiredJianyingImages === 0
      && remoteOwnership.files.length > 0
      && Math.max(0, ...localOwnershipImageCounts) >= remoteOwnership.files.length
    ) {
      log(`本地已有完整权属目录，跳过重复下载：${ownershipTaskName}`);
      markAssetRootSubmitted(ownershipRoot.path);
      continue;
    }
    const ownershipSubmission = await submitNativeDownloadTask(port, {
      targetName: ownershipTaskName,
      savedPath: ownershipRoot.path,
      fsId: ownershipRoot.fsId,
      downloadRoot: assetDownloadRoot,
    });
    if (!ownershipSubmission.submitted) {
      throw new Error(
        `百度网盘权属目录下载任务提交失败：${ownershipTaskName}；原因=${ownershipSubmission.error || "unknown"}`,
      );
    }
    ownershipTaskNames.push(ownershipTaskName);
    markAssetRootSubmitted(ownershipRoot.path);
  }

  // Keep unclassified images separate from ownership evidence and poster selection.
  const productionImageDownloads = [];
  if (downloadAssetMaterials && discoverProofs) {
    for (const image of saved.productionImages) {
      signal?.throwIfAborted();
      if (image.size === 0) continue;
      if (!downloadDir || !image.fsId || !image.size || image.size < 1) {
        throw new Error(`工程图候选文件缺少下载信息：${image.path}`);
      }
      const relative = path.posix.relative(saved.resourceRootPath, image.path);
      const key = createHash("sha256").update(JSON.stringify([image.path, image.fsId, image.size])).digest("hex");
      const root = path.join(downloadDir, "工程图片候选", key);
      await mkdir(root, { recursive: true });
      const file = path.join(root, path.basename(image.name));
      const existing = await stat(file).catch(() => undefined);
      if (existing?.isFile() && existing.size === image.size) {
        productionImageDownloads.push({ file, relative, size: image.size });
        continue;
      }
      const submission = await submitNativeDownloadTask(port, {
        targetName: image.name, savedPath: image.path, fsId: image.fsId,
        isDirectory: false, size: image.size, downloadRoot: root,
      });
      if (!submission.submitted) throw new Error(`候选图片下载提交失败：${relative}；${submission.error}`);
      productionImageDownloads.push({ file, relative, size: image.size });
    }
  }

  // Screenshots may sit at the playlet root beside videos and subdirectories.
  // Download uncovered files individually, never the whole video root.
  if (downloadOwnershipDirectories) {
    const looseScreenshots = remoteOwnership.allFiles.filter(file =>
      isBaiduNamedScreenshotCandidate(file.name) && !assetRootIsCovered(file.path));
    if (looseScreenshots.length && !assetDownloadRoot) throw new Error("下载制作截图时缺少本地素材目录");
    const screenshotRoot = assetDownloadRoot ? path.join(assetDownloadRoot, "工程截图候选") : "";
    if (looseScreenshots.length) await mkdir(screenshotRoot, { recursive: true });
    for (const file of looseScreenshots) {
      if (!file.fsId) throw new Error(`制作截图缺少百度网盘文件 ID：${file.name}`);
      const submission = await submitNativeDownloadTask(port, {
        targetName: file.name, savedPath: file.path, fsId: file.fsId,
        isDirectory: false, size: file.size, downloadRoot: screenshotRoot,
      });
      if (!submission.submitted) throw new Error(`百度网盘制作截图下载任务提交失败：${file.name}；原因=${submission.error || "unknown"}`);
      markAssetRootSubmitted(file.path);
    }
    if (looseScreenshots.length) log(`已单独提交${looseScreenshots.length}张制作截图候选，等待内容识别`);
  }

  // The native client preserves the source basename. Give colliding names
  // distinct download directories and carry that location through verification.
  const posterNameCounts = new Map<string, number>();
  for (const file of remotePosters.files) {
    const key = file.name.normalize("NFC").toLowerCase();
    posterNameCounts.set(key, (posterNameCounts.get(key) ?? 0) + 1);
  }
  const posterSubdir = (file: { name: string; path: string }) =>
    (posterNameCounts.get(file.name.normalize("NFC").toLowerCase()) ?? 0) > 1
      ? "source-" + createHash("sha256").update(file.path).digest("hex").slice(0, 20) : undefined;
  const hasPosterCollisions = [...posterNameCounts.values()].some(count => count > 1);
  for (const posterRoot of downloadAssetMaterials ? remotePosters.roots : []) {
    if (!posterRoot.path) continue;
    // Mixed proof folders and generic nested cover folders must not be
    // downloaded wholesale or lose their cover meaning locally.
    const candidateFilesOnly = Boolean(remotePosters.selection) || hasPosterCollisions || remotePosters.files.some(file => file.posterFileOnly);
    if (assetRootIsCovered(posterRoot.path) && !candidateFilesOnly) continue;
    const downloadPosterFilesOnly = candidateFilesOnly || (!downloadEpisodeVideos && !requireAllDiscoveredAssets) || shouldDownloadMixedPosterAsFile({
      videoRootFullyDownloaded: downloadEpisodeVideos && !limitedEpisodeDownload,
      posterRoot: posterRoot.path,
      videoRoot: remoteVideos.rootPath,
      remoteVideoCount: remoteVideos.allVideoFiles.length,
    });
    if (downloadPosterFilesOnly) {
      if (!assetDownloadRoot) throw new Error("下载混放海报封面时缺少本地素材目录");
      const localPosterRoot = path.join(assetDownloadRoot, "海报封面");
      await mkdir(localPosterRoot, { recursive: true });
      for (const posterFile of remotePosters.files.filter(file => (file.rootPath ?? path.posix.dirname(file.path)) === posterRoot.path)) {
        if (!posterFile.fsId) {
          throw new Error(`海报封面缺少百度网盘文件 ID，无法自动下载：${posterFile.name}`);
        }
        const downloadRoot = path.join(localPosterRoot, posterSubdir(posterFile) ?? "");
        await mkdir(downloadRoot, { recursive: true });
        if (path.basename(posterFile.name) !== posterFile.name) throw new Error("网盘封面文件名包含路径分隔符");
        const existing = await stat(path.join(downloadRoot, posterFile.name)).catch(() => undefined);
        if (downloadEpisodeVideos && existing?.isFile() && posterFile.size && existing.size === posterFile.size) continue;
        const posterSubmission = await submitNativeDownloadTask(port, {
          targetName: posterFile.name,
          savedPath: posterFile.path,
          fsId: posterFile.fsId,
          isDirectory: false,
          size: posterFile.size,
          downloadRoot,
        });
        if (!posterSubmission.submitted) {
          throw new Error(
            `百度网盘混放海报封面下载任务提交失败：${posterFile.name}；原因=${posterSubmission.error || "unknown"}`,
          );
        }
      }
      log(`已单独提交${remotePosters.files.length}张封面，不下载所在目录及视频：${localPosterRoot}`);
      continue;
    }
    if (!posterRoot.fsId) continue;
    assertDedicatedAssetRoot(posterRoot.path, "海报封面");
    const posterTaskName = posterRoot.path.split("/").filter(Boolean).pop() || "海报封面";
    const localPosterCandidates = downloadDir
      ? [path.join(downloadDir, saved.resourceRootName, posterTaskName), path.join(downloadDir, posterTaskName)]
      : [];
    const rootFiles = remotePosters.files.filter(file => (file.rootPath ?? path.posix.dirname(file.path)) === posterRoot.path);
    const cachedFolders = await Promise.all(localPosterCandidates.map(dir => hasExpectedPosterFiles(dir, rootFiles)));
    if (cachedFolders.includes(true)) {
      log(`本地已有海报封面素材，跳过重复下载：${posterTaskName}`);
      markAssetRootSubmitted(posterRoot.path);
      continue;
    }
    const posterSubmission = await submitNativeDownloadTask(port, {
      targetName: posterTaskName,
      savedPath: posterRoot.path,
      fsId: posterRoot.fsId,
      downloadRoot: assetDownloadRoot,
    });
    if (!posterSubmission.submitted) {
      throw new Error(
        `百度网盘海报封面目录下载任务提交失败：${posterTaskName}；原因=${posterSubmission.error || "unknown"}`,
      );
    }
    markAssetRootSubmitted(posterRoot.path);
  }

  if (downloadAssetMaterials && (requiredMetadataTextFiles > 0 || requireAllDiscoveredAssets)) {
    // A synopsis often sits at the playlet root, above the episode directory.
    // Downloading its parent also downloads all nested videos. Submit only the
    // discovered metadata files, just as we do for loose screenshots.
    for (const metadataFile of remoteMetadata.files) {
      if (assetRootIsCovered(metadataFile.path)) continue;
      if (!assetDownloadRoot || !metadataFile.fsId) {
        throw new Error(`剧情资料缺少下载目录或文件 ID：${metadataFile.name}`);
      }
      const metadataDownloadRoot = resolveBaiduMetadataDownloadRoot(assetDownloadRoot, saved.resourceRootPath, metadataFile.path);
      await mkdir(metadataDownloadRoot, { recursive: true });
      const metadataSubmission = await submitNativeDownloadTask(port, {
        targetName: metadataFile.name,
        savedPath: metadataFile.path,
        fsId: metadataFile.fsId,
        isDirectory: false,
        size: metadataFile.size,
        downloadRoot: metadataDownloadRoot,
      });
      if (!metadataSubmission.submitted) {
        throw new Error(
          `百度网盘剧情资料文件下载任务提交失败：${metadataFile.name}；原因=${metadataSubmission.error || "unknown"}`,
        );
      }
      markAssetRootSubmitted(metadataFile.path);
    }
  }

  if (
    downloadAssetMaterials
    && (requiredAiProductionProofFiles > 0 || requireAllDiscoveredAssets || discoverProofs === "production")
  ) {
    for (const proofRoot of remoteAiProductionProofs.roots) {
      if (!proofRoot.path || !proofRoot.fsId || assetRootIsCovered(proofRoot.path)) continue;
      assertDedicatedAssetRoot(proofRoot.path, "AI制作证明");
      const proofTaskName = proofRoot.path.split("/").filter(Boolean).pop() || "AI制作证明";
      const proofSubmission = await submitNativeDownloadTask(port, {
        targetName: proofTaskName,
        savedPath: proofRoot.path,
        fsId: proofRoot.fsId,
        downloadRoot: assetDownloadRoot,
      });
      if (!proofSubmission.submitted) {
        throw new Error(
          `百度网盘AI制作证明下载任务提交失败：${proofTaskName}；原因=${proofSubmission.error || "unknown"}`,
        );
      }
      markAssetRootSubmitted(proofRoot.path);
    }
  }

  if (downloadEpisodeVideos && !limitedEpisodeDownload && !videoSubmitted) {
    await downloadSavedFolderFromClientSearch(port, videoTargetName);
    downloadRoot = await confirmDownloadSetting(port, downloadDir);
    await waitForDownloadSubmitted(port, { ...task, downloadRoot });
  }
  return {
    downloadRoot,
    targetName: downloadTargetName,
    productionImageDownloads,
    posterDownload: (hasPosterCollisions || (!downloadEpisodeVideos && !requireAllDiscoveredAssets) || remotePosters.selection) && downloadAssetMaterials && remotePosters.files.length > 0 && assetDownloadRoot
      ? { root: path.join(assetDownloadRoot, "海报封面"), files: remotePosters.files.map(file => ({ name: file.name, size: file.size, path: file.path, localSubdir: posterSubdir(file) })), selection: remotePosters.selection, resourceNames: remotePosters.resourceNames }
      : undefined,
    remoteResourceRoot: {
      path: saved.resourceRootPath,
      fsId: saved.resourceRootFsId,
    },
    remoteVideos,
    remoteOwnership,
    remotePosters,
    remoteAiProductionProofs,
    remoteMetadata,
    inferredEpisodeCount,
    reusedEpisodeIndexes,
    episodeTaskNames: limitedEpisodeDownload ? pendingEpisodes.map(file => file.name) : undefined,
    temporaryTransfer: saved.temporaryTransfer,
  };
}

async function downloadBaiduNetdiskSharePromise(
  options: BaiduNetdiskShareDownloadOptions,
): Promise<BaiduNetdiskShareDownloadResult> {
  options.signal?.throwIfAborted();
  if (process.platform !== "win32" && process.platform !== "darwin") {
    throw new Error("百度网盘 CDP 下载当前支持 Windows 和 macOS");
  }

  const port = options.port ?? 9337;
  const downloadDir = options.downloadDir?.trim() || DEFAULT_BAIDU_NETDISK_DOWNLOAD_DIR;

  let share: ShareInfo;
  if (typeof options.shareText === "string" && options.shareText.trim()) {
    share = parseBaiduNetdiskShareText(options.shareText);
  } else if (typeof options.shareFile === "string" && options.shareFile.trim()) {
    const loaded = await readShareInfo(options.shareFile);
    share = loaded.share;
  } else {
    throw new Error("必须提供 shareText 或 --share-file，不能使用默认分享文件");
  }

  if (options.resourceName?.trim()) {
    share = {
      ...share,
      name: sanitizeWindowsName(options.resourceName),
    };
  }

  await mkdir(downloadDir, { recursive: true });

  log(`读取分享：${share.name}`);
  log(`默认下载目录：${downloadDir}`);

  await ensureBaiduCdpPort(port);
  options.signal?.throwIfAborted();
  // A live debugging port alone is insufficient: an in-place client update can
  // leave the old process reading invalid module offsets from the new archive.
  // Check before saving the share or creating any native download tasks.
  try {
    await assertBaiduNativeDownloaderReady(port, await getTargets(port));
  } catch (error) {
    if (String(error).includes("BAIDU_NETDISK_CLIENT_RESTART_REQUIRED")) throw error;
    // A reload can invalidate the target. Only retry the read-only preflight.
    options.signal?.throwIfAborted();
    await sleep(500);
    options.signal?.throwIfAborted();
    await assertBaiduNativeDownloaderReady(port, await getTargets(port));
  }
  options.signal?.throwIfAborted();
  log(`使用百度网盘 CDP 端口：${port}`);

  const listTarget = await openBaiduNetdiskSharePage(share, port);
  options.signal?.throwIfAborted();
  const {
    downloadRoot,
    targetName,
    remoteVideos,
    remoteOwnership,
    remotePosters,
    remoteAiProductionProofs,
    remoteMetadata,
    inferredEpisodeCount,
    reusedEpisodeIndexes,
    episodeTaskNames,
    remoteResourceRoot,
    temporaryTransfer,
    productionImageDownloads,
    posterDownload,
  } = await submitSavedDownload(
    port,
    listTarget,
    share,
    downloadDir,
    options.downloadEpisodeVideos === false ? undefined : options.expectedEpisodeCount,
    options.downloadEpisodeVideos === false ? undefined : options.episodeDownloadLimit,
    options.expectedOwnershipCounts,
    options.expectedOwnershipFiles,
    options.expectedPosterImages,
    options.expectedAiProductionProofFiles,
    options.expectedMetadataTextFiles,
    options.downloadEpisodeVideos !== false,
    options.inferEpisodeCount === true,
    options.downloadAssetMaterials !== false,
    options.requireAllDiscoveredAssets === true,
    { localArchiveFallback: Boolean(options.localArchiveTimeoutMs) && options.downloadEpisodeVideos !== false && options.downloadAssetMaterials === false,
      posterFilesOnly: options.downloadEpisodeVideos === false && options.downloadAssetMaterials !== false
      && !options.discoverProofs && options.requireAllDiscoveredAssets !== true && (options.expectedPosterImages ?? 0) > 0
      && (options.expectedOwnershipFiles ?? 0) === 0 && (options.expectedOwnershipCounts?.minimumImages ?? 0) === 0
      && (options.expectedOwnershipCounts?.minimumJianyingImages ?? 0) === 0
      && (options.expectedAiProductionProofFiles ?? 0) === 0 && (options.expectedMetadataTextFiles ?? 0) === 0 },
    options.onTemporaryTransferCreated,
    options.selectEpisodeFiles,
    options.signal,
    options.episodeDownloadNumbers,
    options.discoverProofs,
    options.localEpisodeIndexes,
  );
  const resolvedDownloadRoot = downloadRoot ?? downloadDir;
  const predictedLocalPath = path.join(resolvedDownloadRoot, targetName);
  log(`下载任务已提交，不等待本地完成：${predictedLocalPath}`);

  return {
    share: {
      ...share,
      name: targetName,
    },
    downloadRoot: resolvedDownloadRoot,
    localPath: predictedLocalPath,
    productionImageDownloads,
    posterDownload,
    remoteVideos,
    remoteOwnership,
    remotePosters,
    remoteAiProductionProofs,
    remoteMetadata,
    expectedOwnershipImages: remoteOwnership.files.length,
    expectedOwnershipFiles: remoteOwnership.allFiles.length,
    expectedPosterImages: remotePosters.selection ? 1 : remotePosters.files.length,
    expectedAiProductionProofFiles: remoteAiProductionProofs.files.length,
    expectedMetadataTextFiles: remoteMetadata.textFiles.length,
    expectedMetadataFiles: remoteMetadata.files.length,
    inferredEpisodeCount,
    reusedEpisodeIndexes,
    episodeTaskNames,
    remoteResourceRoot,
    temporaryTransfer,
    completed: false,
    skippedExisting: false,
  };
}

export function downloadBaiduNetdiskShareEffect(
  options: BaiduNetdiskShareDownloadOptions,
): Effect.Effect<BaiduNetdiskShareDownloadResult, BaiduNetdiskAutomationError> {
  return Effect.tryPromise({
    try: () => downloadBaiduNetdiskSharePromise(options).catch(error => {
      if (!(error instanceof LocalArchiveRequired)) throw error;
      return submitArchive(error, options, submitNativeDownloadTask, controlBaiduNetdiskDownloadTask, getBaiduNetdiskDownloadTaskStatus);
    }),
    catch: (error) => classifyBaiduNetdiskAutomationError(error),
  });
}

export function downloadBaiduNetdiskShare(options: BaiduNetdiskShareDownloadOptions) {
  return runPromisePreservingFailure(downloadBaiduNetdiskShareEffect(options));
}
