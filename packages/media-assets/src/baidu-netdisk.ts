import { isDedicatedPosterDirectory, selectLandscapePosterReference } from "./poster-recognition.js";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import sharp from "sharp";
import { readAiImageSource, writeAiImageSource } from "@dramabridge/ai";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import {
  collectEpisodeDirectorySummaries,
  classifyOwnershipProjectProofName,
  composeOwnershipMaterialsIntoTwo,
  episodeFileSummary,
  fileSetSignature,
  hasRequiredOwnershipMaterials,
  isOwnershipDirectoryName,
  isExplicitNonOwnershipImageDirectoryPath,
  isOwnershipScreenshotCandidateDirectory,
  isCompleteEpisodeFileSet,
  listDirectLocalEpisodeFiles,
  listLocalEpisodeFiles,
  listLocalAiProductionProofFiles,
  listLocalOwnershipMaterials,
  listLocalPosterImages,
  recognizePosterCandidates,
  playletDir,
  standardizeEpisodeFilesToRoot,
  standardizeOwnershipMaterialsToRoot,
  standardizePosterImagesToRoot,
  standardizeAiProductionProofFilesToRoot,
  type LocalEpisodeFile,
  type SelectedEpisodeFileIdentity,
  type LocalOwnershipMaterialSet,
  type LocalPosterImageFile,
  type LocalAiProductionProofFile,
  type OwnershipMaterialRequirements,
} from "./index.js";

export type BaiduNetdiskShareInfo = {
  link: string;
  pwd: string;
  name: string;
};

export type BaiduNetdiskShareDownloadResult = {
  productionImageDownloads?: Array<{ file: string; relative: string; size: number }>;
  posterDownload?: { root: string; files: Array<{ name: string; size?: number; path?: string; localSubdir?: string }>; selection?: "unique-root-portrait" | "image-content"; resourceNames?: string[] };
  remotePosters?: { files: Array<{ name: string; path: string; size?: number }> };
  share: BaiduNetdiskShareInfo;
  downloadRoot?: string;
  localPath?: string;
  expectedOwnershipImages?: number;
  expectedOwnershipFiles?: number;
  expectedPosterImages?: number;
  expectedAiProductionProofFiles?: number;
  expectedMetadataTextFiles?: number;
  expectedMetadataFiles?: number;
  inferredEpisodeCount?: number;
  reusedEpisodeIndexes?: number[];
  episodeTaskNames?: string[];
  remoteVideos?: {
    files: SelectedEpisodeFileIdentity[];
    aiSelectionApplied?: boolean;
  };
  remoteMetadata?: {
    files: Array<{ name: string; path: string; size?: number }>;
    textFiles: Array<{ name: string; path: string; size?: number }>;
    roots: Array<{ path: string; fsId?: number | string }>;
  };
  remoteResourceRoot?: {
    path: string;
    fsId: number | string;
  };
  completed: boolean;
  skippedExisting: boolean;
};

export type BaiduNetdiskDownloadTaskStatus = {
  found: boolean;
  name?: string;
  localPath?: string;
  status?: string;
  size?: number;
  finishSize?: number;
  rate?: string;
  completed: boolean;
  tasks: string[];
};

export type BaiduNetdiskEpisodeVideoProgress = {
  phase: "existing-complete" | "download-submitted" | "downloading" | "standardized" | "scan";
  localPath?: string;
  downloadRoot?: string;
  nativeStatus?: string;
  speedText?: string;
  progressPercent?: number;
  transferredBytes?: number;
  totalBytes?: number;
  skippedExisting?: boolean;
};

export type EnsureBaiduNetdiskEpisodeVideosOptions = {
  shareText: string;
  resourceName: string;
  localEpisodeVideoRoot: string;
  episodeCount?: number;
  /** Download only episodes 1..N. This is opt-in and does not change normal platform downloads. */
  episodeDownloadLimit?: number;
  episodeDownloadNumbers?: number[];
  inferEpisodeCount?: boolean;
  downloadEpisodeVideos?: boolean;
  downloadAssetMaterials?: boolean;
  forceAssetDownload?: boolean;
  skipPosterValidation?: boolean;
  requiredOwnership?: OwnershipMaterialRequirements;
  requiredOwnershipFiles?: number;
  requiredPosterImages?: number;
  requiredAiProductionProofFiles?: number;
  requiredMetadataTextFiles?: number;
  discoverProofs?: "ownership" | "production";
  /** Wait for every remotely discovered optional asset instead of only caller requirements. */
  requireAllDiscoveredAssets?: boolean;
  mergeOwnershipMaterials?: boolean;
  downloadDir?: string;
  downloadTaskName?: string;
  sourceLocalPath?: string;
  timeoutMs?: number;
  /** End monitoring without cancelling a native download whose bytes and files have stopped changing. */
  noProgressTimeoutMs?: number;
  pollIntervalMs?: number;
  stableCompletePolls?: number;
  signal?: AbortSignal;
  downloadShare: (request: {
    shareText: string;
    resourceName: string;
    expectedEpisodeCount?: number;
    episodeDownloadLimit?: number;
    episodeDownloadNumbers?: number[];
    localEpisodeIndexes?: number[];
    inferEpisodeCount?: boolean;
    expectedOwnershipCounts?: OwnershipMaterialRequirements;
    expectedOwnershipFiles?: number;
    expectedPosterImages?: number;
    expectedAiProductionProofFiles?: number;
    expectedMetadataTextFiles?: number;
    downloadEpisodeVideos?: boolean;
    downloadAssetMaterials?: boolean;
    discoverProofs?: "ownership" | "production";
    requireAllDiscoveredAssets?: boolean;
    downloadDir: string;
  }) => Promise<BaiduNetdiskShareDownloadResult>;
  getDownloadTaskStatus?: (request: {
    targetName: string;
    targetNames?: string[];
    expectedDownloadRoot?: string;
  }) => Promise<BaiduNetdiskDownloadTaskStatus | undefined>;
  cancelDownloadTask?: (request: {
    targetName: string;
    downloadRoot?: string;
  }) => Promise<void>;
  onStableEpisodeFiles?: (files: LocalEpisodeFile[]) => void;
  onProgress?: (progress: BaiduNetdiskEpisodeVideoProgress) => void | Promise<void>;
  onLog?: (message: string) => void;
};

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error("任务已终止");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(abortError(signal));

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type EnsureBaiduNetdiskEpisodeVideosResult = {
  localPath: string;
  episodeCount: number;
  skippedExisting: boolean;
  completed: boolean;
};

export function resolveBaiduNetdiskAssetCompletionRequirements(options: {
  requiredOwnershipImages?: number;
  requiredOwnershipFiles?: number;
  requiredPosterImages?: number;
  requiredAiProductionProofFiles?: number;
  discoveredOwnershipImages?: number;
  discoveredOwnershipFiles?: number;
  discoveredPosterImages?: number;
  discoveredAiProductionProofFiles?: number;
  requiredMetadataTextFiles?: number;
  discoveredMetadataFiles?: number;
  discoverProofs?: "ownership" | "production";
  requireAllDiscoveredAssets?: boolean;
}) {
  const count = (value: number | undefined) =>
    Number.isFinite(value) ? Math.max(0, Math.floor(value!)) : 0;
  const requiredCount = (required: number | undefined, discovered: number | undefined, includeDiscovered = false) => {
    const normalizedRequired = count(required);
    return options.requireAllDiscoveredAssets || includeDiscovered
      ? Math.max(normalizedRequired, count(discovered))
      : normalizedRequired;
  };

  return {
    ownershipImages: requiredCount(
      options.requiredOwnershipImages,
      options.discoveredOwnershipImages,
      Boolean(options.discoverProofs),
    ),
    ownershipFiles: requiredCount(
      options.requiredOwnershipFiles,
      options.discoveredOwnershipFiles,
      Boolean(options.discoverProofs),
    ),
    posterImages: requiredCount(
      options.requiredPosterImages,
      options.discoveredPosterImages,
    ),
    aiProductionProofFiles: requiredCount(
      options.requiredAiProductionProofFiles,
      options.discoveredAiProductionProofFiles,
      options.discoverProofs === "production",
    ),
    metadataFiles: requiredCount(
      options.requiredMetadataTextFiles,
      options.discoveredMetadataFiles,
    ),
  };
}

function taskProgressPercent(finishSize?: number, size?: number) {
  if (!Number.isFinite(finishSize) || !Number.isFinite(size) || !size || size <= 0) {
    return undefined;
  }

  return Math.round(Math.min(Math.max((finishSize! / size) * 100, 0), 100) * 10) / 10;
}

function normalizeDownloadProgress(transferredBytes: number, totalBytes: number | undefined) {
  if (!Number.isFinite(transferredBytes) || transferredBytes < 0) {
    return {
      progressPercent: undefined,
      transferredBytes: undefined,
      totalBytes:
        Number.isFinite(totalBytes) && totalBytes && totalBytes > 0 ? totalBytes : undefined,
    };
  }

  if (!Number.isFinite(totalBytes) || !totalBytes || totalBytes <= 0) {
    return {
      progressPercent: undefined,
      transferredBytes,
      totalBytes: undefined,
    };
  }

  if (transferredBytes > totalBytes) {
    return {
      progressPercent: undefined,
      transferredBytes,
      totalBytes: undefined,
    };
  }

  return {
    progressPercent: taskProgressPercent(transferredBytes, totalBytes),
    transferredBytes,
    totalBytes,
  };
}

function samePath(left: string, right: string) {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

function currentDownloadLocalPaths(
  paths: Array<string | undefined>,
  targetRoot: string,
  resourceName: string,
) {
  const standardTargetDir = playletDir(targetRoot, resourceName);
  const normalized = paths
    .filter((item): item is string => Boolean(item?.trim()))
    .map((item) => path.resolve(item));
  const nonStandard = normalized.filter((item) => !samePath(item, standardTargetDir));
  const candidates = nonStandard.length > 0 ? nonStandard : normalized;

  return [...new Map(candidates.map((item) => [item.toLowerCase(), item])).values()];
}

async function localEpisodeCandidateDirs(localPath: string) {
  const baseDir = localPath;
  return [
    baseDir,
    path.join(baseDir, "成片"),
    path.join(baseDir, "成品"),
    path.join(baseDir, "视频"),
    path.join(baseDir, "正片"),
  ];
}

async function listCurrentDownloadEpisodeFiles(
  localPaths: string[],
  targetRoot: string,
  resourceName: string,
  selectedEpisodeFiles?: SelectedEpisodeFileIdentity[],
) {
  const candidates: Array<{ label: string; files: LocalEpisodeFile[] }> = [];
  const seenDirs = new Set<string>();

  for (const localPath of localPaths) {
    for (const dir of await localEpisodeCandidateDirs(localPath)) {
      const key = path.resolve(dir).toLowerCase();
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      candidates.push({
        label: dir,
        files: await listDirectLocalEpisodeFiles(dir, resourceName, selectedEpisodeFiles),
      });
    }
    candidates.push({
      label: `${localPath} (recursive)`,
      files: await listLocalEpisodeFiles({
        root: localPath,
        resourceName,
        allowArbitraryDir: true,
        selectedEpisodeFiles,
      }),
    });
  }

  if (candidates.length <= 0) {
    candidates.push({
      label: playletDir(targetRoot, resourceName),
      files: await listLocalEpisodeFiles({
        root: targetRoot,
        resourceName,
        selectedEpisodeFiles,
      }),
    });
  }

  return (
    candidates.sort(
      (left, right) =>
        right.files.length - left.files.length || left.label.localeCompare(right.label),
    )[0]?.files ?? []
  );
}

async function listCurrentOwnershipMaterials(
  localPaths: string[],
  targetRoot: string,
  resourceName: string,
  deduplicateByContent = true,
  includePortraitImages = false,
): Promise<LocalOwnershipMaterialSet> {
  const downloaded: LocalOwnershipMaterialSet = [];
  const seen = new Set<string>();

  for (const localPath of localPaths) {
    const key = path.resolve(localPath).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const materials = await listLocalOwnershipMaterials({
      root: localPath,
      resourceName,
      rootIsResourceDir: true,
      deduplicateByContent,
      includePortraitImages,
    });
    downloaded.push(...materials);
  }

  // Once a downloaded ownership directory is present, treat that complete directory as
  // authoritative. Mixing previously standardized copies back in would duplicate images.
  const standardOwnershipDir = path.join(playletDir(targetRoot, resourceName), "权属文件");
  const externalDownloaded = downloaded.filter((file) => {
    const relative = path.relative(standardOwnershipDir, file.file);
    return relative.startsWith("..") || path.isAbsolute(relative);
  });
  const combined = externalDownloaded.length > 0
    ? externalDownloaded
    : downloaded.length > 0
      ? downloaded
    : await listLocalOwnershipMaterials({
        root: targetRoot,
        resourceName,
        deduplicateByContent,
        includePortraitImages,
      });
  return [...new Map(
    combined.map((file) => [path.resolve(file.file).toLowerCase(), file]),
  ).values()];
}

type LocalRawOwnershipFile = {
  file: string;
  size: number;
  modifiedAtMs: number;
};

async function listCurrentRawOwnershipFiles(
  localPaths: string[],
  targetRoot: string,
  resourceName: string,
) {
  const files = new Map<string, LocalRawOwnershipFile>();
  const roots = [...new Set([
    ...localPaths,
    playletDir(targetRoot, resourceName),
  ].map((item) => path.resolve(item)))];
  const walk = async (
    directory: string,
    inOwnershipDirectory: boolean,
    depth: number,
  ): Promise<void> => {
    if (depth > 8) return;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    const currentOwnershipScope = inOwnershipDirectory
      || (!isExplicitNonOwnershipImageDirectoryPath(path.relative(playletDir(targetRoot, resourceName), directory))
        && isOwnershipScreenshotCandidateDirectory(entries));
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(
          file,
          currentOwnershipScope || isOwnershipDirectoryName(entry.name),
          depth + 1,
        );
      } else if (
        currentOwnershipScope
        && entry.isFile()
        && /\.(?:jpe?g|png|bmp|webp|pdf)$/i.test(entry.name)
      ) {
        const info = await stat(file).catch(() => undefined);
        if (info?.isFile() && info.size > 0) {
          files.set(path.resolve(file).toLowerCase(), {
            file,
            size: info.size,
            modifiedAtMs: info.mtimeMs,
          });
        }
      }
    }
  };
  for (const root of roots) {
    await walk(root, isOwnershipDirectoryName(path.basename(root)), 0);
  }
  return [...files.values()].sort((left, right) =>
    left.file.localeCompare(right.file, "zh-CN", { numeric: true })
  );
}

function downloadedPosterPath(root: string, entry: { name: string; localSubdir?: string }) {
  if (!entry.name || entry.name === "." || entry.name === ".." || /[\\/]/.test(entry.name)
    || entry.localSubdir && !/^source-[0-9a-f]{20}$/.test(entry.localSubdir)) throw new Error("封面文件位置无效");
  return path.join(root, entry.localSubdir ?? "", entry.name);
}

async function listCurrentPosterImages(
  localPaths: string[],
  targetRoot: string,
  resourceName: string,
  candidateDownload?: BaiduNetdiskShareDownloadResult['posterDownload'],
  remoteFiles: Array<{ name: string; path: string }> = [],
): Promise<LocalPosterImageFile[]> {
  const recordSources = async (files: LocalPosterImageFile[]) => {
    for (const file of files) {
      const existing = await readAiImageSource(file.file);
      if (existing?.netdiskPath) continue;
      const matches = remoteFiles.filter(remote => remote.name === file.name);
      if (matches.length === 1) await writeAiImageSource(file.file, {
        name: matches[0].name, netdiskPath: matches[0].path, originalFile: file.file,
      });
    }
    return files;
  };
  if (candidateDownload?.selection) {
    const candidates: LocalPosterImageFile[] = [];
    for (const expected of candidateDownload.files) {
      if (path.basename(expected.name) !== expected.name) throw new Error('封面候选文件名包含无效路径');
      const file = downloadedPosterPath(candidateDownload.root, expected);
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile() || info.size <= 0 || expected.size && info.size !== expected.size) return [];
      const metadata = await sharp(file).metadata().catch(() => undefined);
      if (!metadata?.width || !metadata.height) return [];
      try { await sharp(file).stats(); } catch { return []; }
      const rotated = [5, 6, 7, 8].includes(metadata.orientation ?? 1);
      candidates.push({ name: expected.name, file, size: info.size,
        width: rotated ? metadata.height : metadata.width, height: rotated ? metadata.width : metadata.height });
      if (expected.path) await writeAiImageSource(file, { name: expected.name, netdiskPath: expected.path, originalFile: file });
    }
    await recordSources(candidates);
    return requireRecognizedPosters(candidates, candidateDownload, resourceName);
  }
  const downloaded: LocalPosterImageFile[] = [];
  const seen = new Set<string>();
  for (const localPath of localPaths) {
    const key = path.resolve(localPath).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    downloaded.push(...await listLocalPosterImages({
      root: localPath,
      resourceName,
      rootIsResourceDir: true,
      includeAllMatches: true,
    }));
  }

  const standardPosterDir = path.join(playletDir(targetRoot, resourceName), "海报封面");
  const externalDownloaded = downloaded.filter((file) => {
    const relative = path.relative(standardPosterDir, file.file);
    return relative.startsWith("..") || path.isAbsolute(relative);
  });
  if (downloaded.length === 0) return recordSources(await listLocalPosterImages({ root: targetRoot, resourceName, includeAllMatches: true }));
  // Individual downloads (for example a highlight cover) can exist only in the
  // standard folder while other variants remain in their original directory.
  // Count each named asset once, preferring its original over a copied variant.
  const unique = new Map<string, LocalPosterImageFile>();
  const sources = new Map([...externalDownloaded, ...downloaded].map(image => [image.file, image]));
  for (const image of sources.values()) {
    const key = image.name.toLowerCase() + "#" + createHash("sha256").update(await readFile(image.file)).digest("hex");
    if (!unique.has(key)) unique.set(key, image);
  }
  return recordSources([...unique.values()]);
}

async function requireRecognizedPosters(candidates: LocalPosterImageFile[], download: NonNullable<BaiduNetdiskShareDownloadResult["posterDownload"]>, title: string) {
  const namedDirectoryFiles = new Set(download.files.filter(file => file.path
    && isDedicatedPosterDirectory(path.posix.basename(path.posix.dirname(file.path))))
    .map(file => downloadedPosterPath(download.root, file)));
  const selected = await recognizePosterCandidates(candidates, { root: download.root, title, namedDirectoryFiles });
  // Only classify fully decoded, strictly landscape candidates as missing covers.
  // Explicit landscape posters have already been selected above and remain usable.
  if (!selected.length && candidates.length > 0 && candidates.every(file =>
    file.width !== undefined && file.height !== undefined
    && file.width > 0 && file.height > 0 && file.width > file.height
  )) {
    throw Object.assign(new Error('[poster-landscape-only] 候选图片全部为横图，且未识别到明确封面，可使用 AI 生成封面。'), {
      landscapeReferenceFile: await selectLandscapePosterReference(candidates, download.root, title),
      _tag: "RemoteMaterialValidationError",
      material: "poster",
    });
  }
  if (!selected.length) throw Object.assign(new Error('[poster-candidates-ambiguous] 候选图片已下载，但缺少足够证据确定封面。'
    + '未找到可确认属于本剧的封面，请核对海报上印的剧名。候选：'
    + candidates.map(file => `${file.name}(${file.width}×${file.height})`).join('、')), { _tag: 'RemoteMaterialValidationError', material: 'poster' });
  return selected;
}

async function listCurrentAiProductionProofFiles(
  localPaths: string[],
  targetRoot: string,
  resourceName: string,
): Promise<LocalAiProductionProofFile[]> {
  const downloaded: LocalAiProductionProofFile[] = [];
  const seen = new Set<string>();
  for (const localPath of localPaths) {
    const key = path.resolve(localPath).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    downloaded.push(...await listLocalAiProductionProofFiles({
      root: localPath,
      resourceName,
      rootIsResourceDir: true,
    }));
  }
  return downloaded.length > 0
    ? downloaded
    : listLocalAiProductionProofFiles({ root: targetRoot, resourceName });
}

type LocalMetadataFile = {
  file: string;
  name: string;
  size: number;
  modifiedAtMs: number;
  isText: boolean;
};

async function listCurrentMetadataFiles(
  localPaths: string[],
  targetRoot: string,
  resourceName: string,
  directoryNames: string[] = [],
) {
  const standardResourceDir = playletDir(targetRoot, resourceName);
  const roots = new Map<string, string>();
  const addRoot = (value: string) => roots.set(path.resolve(value).toLowerCase(), value);
  const expectedDirectoryNames = new Set(
    directoryNames
      .map((value) => path.basename(value.trim()))
      .filter((value) => value && value !== "." && value !== ".."),
  );
  addRoot(path.join(standardResourceDir, "海报封面", "剧情资料"));
  addRoot(path.join(standardResourceDir, "海报封面", "原始图片"));
  for (const localPath of localPaths) {
    for (const directoryName of expectedDirectoryNames) {
      if (path.basename(localPath) === directoryName) addRoot(localPath);
      addRoot(path.join(localPath, directoryName));
      addRoot(path.join(localPath, resourceName, directoryName));
    }
  }

  // A shared folder can contain an uploader-prefixed wrapper (for example
  // `A刘晓-剧名/简介`) whose name is different from the task's resourceName.
  // Search only inside this task's download roots and only for directory names
  // that the remote metadata listing explicitly reported.
  const findNestedMetadataRoots = async (directory: string, depth: number): Promise<void> => {
    if (depth > 8 || expectedDirectoryNames.size === 0) return;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const nestedDirectory = path.join(directory, entry.name);
      if (expectedDirectoryNames.has(entry.name)) {
        addRoot(nestedDirectory);
        continue;
      }
      await findNestedMetadataRoots(nestedDirectory, depth + 1);
    }
  };
  for (const localPath of localPaths) await findNestedMetadataRoots(localPath, 0);

  const files = new Map<string, LocalMetadataFile>();
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > 8) return;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(file, depth + 1);
        continue;
      }
      if (!entry.isFile() || !/\.(?:txt|md|docx?|rtf|png|jpe?g|bmp|webp)$/i.test(entry.name)) continue;
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile() || info.size <= 0) continue;
      files.set(path.resolve(file).toLowerCase(), {
        file,
        name: entry.name,
        size: info.size,
        modifiedAtMs: info.mtimeMs,
        isText: /\.(?:txt|md|docx?|rtf)$/i.test(entry.name),
      });
    }
  };
  for (const root of roots.values()) await walk(root, 0);
  return [...files.values()].sort((left, right) =>
    left.file.localeCompare(right.file, "zh-CN", { numeric: true })
  );
}

function ownershipSignature(materials: LocalOwnershipMaterialSet) {
  return materials
    .map((file) => `${file.file}:${file.size}`)
    .join("|");
}

function rawOwnershipSignature(files: LocalRawOwnershipFile[]) {
  return files.map((file) => `${file.file}:${file.size}:${file.modifiedAtMs}`).join("|");
}

async function preserveOwnershipDocuments(options: {
  files: LocalRawOwnershipFile[];
  targetRoot: string;
  resourceName: string;
  onLog?: (message: string) => void;
}) {
  const documents = options.files.filter((file) => path.extname(file.file).toLowerCase() === ".pdf");
  if (documents.length === 0) return;
  const targetDir = path.join(playletDir(options.targetRoot, options.resourceName), "权属文件");
  await mkdir(targetDir, { recursive: true });
  for (const document of documents) {
    const relative = path.relative(targetDir, document.file);
    if (!relative.startsWith("..") && !path.isAbsolute(relative)) continue;
    const parsed = path.parse(path.basename(document.file));
    let target = path.join(targetDir, parsed.base);
    let suffix = 1;
    while (true) {
      const existing = await stat(target).catch(() => undefined);
      if (!existing) break;
      if (existing.size === document.size) {
        target = "";
        break;
      }
      target = path.join(targetDir, `${parsed.name}-${suffix}${parsed.ext}`);
      suffix += 1;
    }
    if (target) await copyFile(document.file, target);
  }
  options.onLog?.(`[video-assets] 权属 PDF 持久化完成：文件=${documents.length} dir=${targetDir}`);
}

function posterSignature(files: LocalPosterImageFile[]) {
  return files.map((file) => `${file.file}:${file.size}`).join("|");
}

function aiProductionProofSignature(files: LocalAiProductionProofFile[]) {
  return files.map((file) => `${file.file}:${file.size}`).join("|");
}

function metadataSignature(files: LocalMetadataFile[]) {
  return files.map((file) => `${file.file}:${file.size}:${file.modifiedAtMs}`).join("|");
}

async function standardizeCompleteResources(options: {
  preserveProductionSource?: boolean;
  files: LocalEpisodeFile[];
  ownership: LocalOwnershipMaterialSet;
  rawOwnershipFiles: LocalRawOwnershipFile[];
  posters: LocalPosterImageFile[];
  aiProductionProofs: LocalAiProductionProofFile[];
  metadataFiles: LocalMetadataFile[];
  ownershipRequirements: OwnershipMaterialRequirements;
  targetRoot: string;
  resourceName: string;
  standardizeEpisodeVideos?: boolean;
  preserveOtherEpisodes?: boolean;
  onLog?: (message: string) => void;
}) {
  await standardizeOwnershipMaterialsToRoot({
    materials: options.ownership,
    preserveProductionSource: options.preserveProductionSource,
    requirements: options.ownershipRequirements,
    targetRoot: options.targetRoot,
    resourceName: options.resourceName,
    onLog: options.onLog,
  });
  await preserveOwnershipDocuments({
    files: options.rawOwnershipFiles,
    targetRoot: options.targetRoot,
    resourceName: options.resourceName,
    onLog: options.onLog,
  });
  await standardizePosterImagesToRoot({
    files: options.posters,
    metadataSourceFiles: options.metadataFiles.map((file) => file.file),
    targetRoot: options.targetRoot,
    resourceName: options.resourceName,
    onLog: options.onLog,
  });
  if (options.aiProductionProofs.length > 0) {
    await standardizeAiProductionProofFilesToRoot({
      files: options.aiProductionProofs,
      targetRoot: options.targetRoot,
      resourceName: options.resourceName,
      onLog: options.onLog,
    });
  }
  if (options.standardizeEpisodeVideos !== false) {
    return standardizeEpisodeFilesToRoot({
      preserveOtherEpisodes: options.preserveOtherEpisodes,
      files: options.files,
      targetRoot: options.targetRoot,
      resourceName: options.resourceName,
      onLog: options.onLog,
    });
  }
  return playletDir(options.targetRoot, options.resourceName);
}

async function composeStandardizedOwnershipMaterials(options: {
  targetRoot: string;
  resourceName: string;
  requirements: OwnershipMaterialRequirements;
}) {
  const materials = await listLocalOwnershipMaterials({ root: options.targetRoot, resourceName: options.resourceName });
  const selected = materials;
  if (selected.length === 0) return undefined;
  const output = await composeOwnershipMaterialsIntoTwo({
    files: selected,
    outputDir: path.join(playletDir(options.targetRoot, options.resourceName), "权属文件"),
    resourceName: options.resourceName,
  });
  return output;
}

async function logEpisodeDirectoryDetails(options: {
  root: string;
  resourceName: string;
  episodeCount: number;
  reason: string;
  recursive?: boolean;
  onLog?: (message: string) => void;
}) {
  options.onLog?.(
    `[video-assets] 本地剧集目录扫描：reason=${options.reason} root=${options.root} resource=${options.resourceName} expected=${options.episodeCount}`,
  );
  const summaries = await collectEpisodeDirectorySummaries({
    root: options.root,
    resourceName: options.resourceName,
    recursive: options.recursive,
  });
  const logged = summaries.slice(0, 8);

  if (logged.length <= 0) {
    options.onLog?.(
      options.recursive
        ? `[video-assets] 本地目录详情：${options.root} 未发现可读取目录或文件`
        : `[video-assets] 本地标准目录未发现完整文件：${playletDir(options.root, options.resourceName)}`,
    );
    return;
  }

  for (const summary of logged) {
    const sample = summary.matchedMp4.slice(0, 5).join(" | ") || "无";
    const unmatched =
      summary.unmatchedMp4.length > 0 ? ` unmatched=${summary.unmatchedMp4.length}` : "";
    options.onLog?.(
      `[video-assets] 本地目录：${summary.dir} 文件=${summary.fileCount} 目录=${summary.directoryCount}` +
      ` matched=${summary.matchedMp4.length}/${options.episodeCount} 示例=${sample}${unmatched}`,
    );
  }
}

async function waitForRequiredPosters(options: Parameters<typeof waitForCompleteLocalEpisodeVideos>[0]) {
  const download = options.posterDownload!;
  const started = Date.now();
  let previous = "", stable = 0, missing = 0, invalid = 0, unavailable = 0;
  let detail = "等待客户端下载封面";
  while (Date.now() - started < options.timeoutMs) {
    throwIfAborted(options.signal);
    const posters: LocalPosterImageFile[] = [];
    const signatures: string[] = [];
    for (const expected of download.files) {
      if (path.basename(expected.name) !== expected.name) throw new Error("封面文件名包含无效路径");
      const file = downloadedPosterPath(download.root, expected);
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile() || info.size <= 0) { detail = `封面尚未落盘：${expected.name}`; continue; }
      if (expected.size && info.size !== expected.size) {
        detail = `封面未下载完整：${expected.name}（${info.size}/${expected.size}字节）`; continue;
      }
      try {
        const image = sharp(file);
        const metadata = await image.metadata();
        await image.stats(); // Decode pixels: a readable header alone does not prove completion.
        if (!metadata.width || !metadata.height) throw new Error("图片尺寸无效");
        const rotated = [5, 6, 7, 8].includes(metadata.orientation ?? 1);
        posters.push({ name: expected.name, file, size: info.size,
          width: rotated ? metadata.height : metadata.width, height: rotated ? metadata.width : metadata.height });
        if (expected.path) await writeAiImageSource(file, { name: expected.name, netdiskPath: expected.path, originalFile: file });
        signatures.push(`${file}:${info.size}:${info.mtimeMs}`);
      } catch { detail = `封面图片不完整或已损坏：${expected.name}`; }
    }
    const signature = signatures.join("|");
    const candidatesReady = !download.selection || posters.length === download.files.length;
    const selected = download.selection && candidatesReady ? await requireRecognizedPosters(posters, download, options.resourceName) : posters;
    stable = candidatesReady && selected.length >= options.requiredPosterImages ? signature === previous ? stable + 1 : 1 : 0;
    previous = signature;
    if (stable >= options.stableCompletePolls) {
      options.onLog?.(`[video-assets] 封面校验完成：候选=${posters.length}，选用=${selected.map(file => `${file.name}(${file.width}×${file.height})`).join('、')}`);
      await standardizePosterImagesToRoot({ files: selected, targetRoot: options.targetRoot, resourceName: options.resourceName, onLog: options.onLog });
      return playletDir(options.targetRoot, options.resourceName);
    }
    let status: BaiduNetdiskDownloadTaskStatus | undefined;
    const pending = download.files.find(expected => !posters.some(file => file.file === downloadedPosterPath(download.root, expected))) ?? download.files[0];
    try {
      status = await options.getDownloadTaskStatus?.({
        targetName: pending.name,
        // A single-file lookup retains the client's original status, including pause/error.
        expectedDownloadRoot: path.dirname(downloadedPosterPath(download.root, pending)),
      });
      if (options.getDownloadTaskStatus && !status) throw new Error("客户端下载状态不可用");
      unavailable = 0;
    } catch (error) {
      detail = `无法读取百度网盘封面下载状态：${error instanceof Error ? error.message : String(error)}`;
      unavailable += 1;
      if (unavailable >= 3) throw new Error(`[poster-download-status] ${detail}。文件：${pending.name}；下载目录：${download.root}。请检查百度网盘客户端后重试`, { cause: error });
    }
    if (status) {
      missing = status.found ? 0 : missing + 1;
      invalid = (status.completed || status.status === "4") && (!candidatesReady || posters.length < options.requiredPosterImages) ? invalid + 1 : 0;
      if (missing >= 3) throw new Error(`[poster-download-missing] 客户端未找到封面下载任务「${pending.name}」。${detail}；下载目录：${download.root}`);
      if (invalid >= 3) {
        if (posters.length >= Math.max(1, options.requiredPosterImages)) {
          const usable = download.selection ? await requireRecognizedPosters(posters, download, options.resourceName) : posters;
          if (usable.length >= options.requiredPosterImages) {
            await standardizePosterImagesToRoot({ files: usable, targetRoot: options.targetRoot, resourceName: options.resourceName, onLog: options.onLog });
            return playletDir(options.targetRoot, options.resourceName);
          }
        }
        throw Object.assign(new Error(`[poster-download-invalid] 客户端显示封面已下载完成，但${detail}；下载目录：${download.root}`),
          { _tag: "RemoteMaterialValidationError", material: "poster" });
      }
      const stopped = ({ "0": "已删除", "3": "已暂停", "5": "失败" } as Record<string, string>)[status.status || ""];
      if (stopped || /暂停|失败|错误|paused|failed|error/i.test(status.status || "")) {
        throw new Error(`[poster-download-stopped] 封面下载${stopped || status.status}：${pending.name}。请在百度网盘检查此文件后重试；下载目录：${download.root}`);
      }
      await options.onProgress?.({ phase: "downloading", nativeStatus: status.status, localPath: download.root, speedText: status.rate, ...normalizeDownloadProgress(status.finishSize ?? 0, status.size) });
    }
    options.onLog?.(`[video-assets] 封面下载：${posters.length}/${options.requiredPosterImages}，${detail}`);
    await waitWithSignal(options.pollIntervalMs, options.signal);
  }
  throw new Error(`[poster-download-timeout] 等待原版封面下载超时（${Math.round(options.timeoutMs / 6000) / 10}分钟）：${detail}；仅下载封面，视频在云端转存。下载目录：${download.root}`);
}

const statusRetryLimit = 5;
const statusRetryDelayMs = 10_000;

// Only inspect the current task's temporary files when native progress is inconclusive.
// A partial file is evidence of activity, never evidence of a complete episode.
async function partialDownloadSignature(root: string, depth = 0): Promise<string> {
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw new Error(`[download-task-status-unavailable] 无法核对下载目录，已保留原下载。${error}`);
  });
  const parts: string[] = [];
  for (const entry of entries) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory() && depth < 5) {
      const nested = await partialDownloadSignature(file, depth + 1);
      if (nested) parts.push(nested);
    } else if (entry.isFile() && /\.(downloading|bdtmp)$/i.test(entry.name)) {
      const info = await stat(file).catch(error => {
        if (error.code === "ENOENT") return undefined;
        throw new Error(`[download-task-status-unavailable] 无法核对临时文件，已保留原下载。${error}`);
      });
      if (info) parts.push(file + ":" + info.size + ":" + info.mtimeMs);
    }
  }
  return parts.sort().join("|");
}

async function waitForCompleteLocalEpisodeVideos(options: {
  skipPosterValidation?: boolean;
  posterDownload?: BaiduNetdiskShareDownloadResult["posterDownload"];
  remotePosterFiles?: Array<{ name: string; path: string }>;
  targetRoot: string;
  resourceName: string;
  episodeCount: number;
  requireEpisodeVideos: boolean;
  reuseLocalEpisodes?: boolean;
  reusedIndexes: Set<number>;
  ownershipRequirements: OwnershipMaterialRequirements;
  requiredOwnershipFiles: number;
  requiredPosterImages: number;
  requiredAiProductionProofFiles: number;
  requiredMetadataTextFiles: number;
  mergeOwnershipMaterials?: boolean;
  sourceLocalPath?: string;
  assetSourceLocalPath?: string;
  downloadTaskName?: string;
  downloadTaskNames?: string[];
  expectedDownloadRoot?: string;
  expectedOwnershipImages?: number;
  expectedOwnershipFiles?: number;
  expectedPosterImages?: number;
  expectedAiProductionProofFiles?: number;
  expectedMetadataFiles?: number;
  metadataDirectoryNames?: string[];
  discoverProofs?: "ownership" | "production";
  requireAllDiscoveredAssets?: boolean;
  timeoutMs: number;
  noProgressTimeoutMs?: number;
  pollIntervalMs: number;
  stableCompletePolls: number;
  selectedEpisodeFiles?: SelectedEpisodeFileIdentity[];
  episodeDownloadLimit?: number;
  episodeDownloadNumbers?: number[];
  signal?: AbortSignal;
  getDownloadTaskStatus?: EnsureBaiduNetdiskEpisodeVideosOptions["getDownloadTaskStatus"];
  onStableEpisodeFiles?: EnsureBaiduNetdiskEpisodeVideosOptions["onStableEpisodeFiles"];
  onProgress?: EnsureBaiduNetdiskEpisodeVideosOptions["onProgress"];
  onLog?: EnsureBaiduNetdiskEpisodeVideosOptions["onLog"];
}) {
  if (options.posterDownload && !options.requireEpisodeVideos && !options.requireAllDiscoveredAssets && !options.discoverProofs
    && !options.requiredOwnershipFiles && !options.requiredAiProductionProofFiles && !options.requiredMetadataTextFiles
    && !options.ownershipRequirements.minimumImages && !options.ownershipRequirements.minimumJianyingImages) {
    return waitForRequiredPosters(options);
  }
  const completedDownloadStallPollLimit = 15;
  const missingNativeTaskPollLimit = 3;
  const startedAt = Date.now();
  const assetRequirements = resolveBaiduNetdiskAssetCompletionRequirements({
    requiredOwnershipImages: options.ownershipRequirements.minimumImages,
    requiredOwnershipFiles: options.requiredOwnershipFiles,
    requiredPosterImages: options.requiredPosterImages,
    requiredAiProductionProofFiles: options.requiredAiProductionProofFiles,
    discoveredOwnershipImages: options.expectedOwnershipImages,
    discoveredOwnershipFiles: options.expectedOwnershipFiles,
    discoveredPosterImages: options.expectedPosterImages,
    discoveredAiProductionProofFiles: options.expectedAiProductionProofFiles,
    requiredMetadataTextFiles: options.requiredMetadataTextFiles,
    discoveredMetadataFiles: options.expectedMetadataFiles,
    discoverProofs: options.discoverProofs,
    requireAllDiscoveredAssets: options.requireAllDiscoveredAssets,
  });
  const stableSignatures = new Map<string, { signature: string; count: number }>();
  const stableEpisodeFiles = new Map<string, {
    signature: string;
    count: number;
    dispatchedSignature?: string;
  }>();
  let lastProgressLogAt = 0;
  let stalledEpisodeSignature: string | undefined;
  let stalledEpisodePolls = 0;
  let missingPosterPolls = 0;
  let missingNativeTaskSignature: string | undefined;
  let missingNativeTaskPolls = 0;
  let lastNativeBytes: number | undefined;
  let lastAdvanceAt = startedAt;
  let lastLocalSignature: string | undefined;
  let unavailableNativeTaskPolls = 0;
  let unconfirmedSignature: string | undefined;
  let lastStatusError: string | undefined;

  const readEpisodes = async (paths: string[]) => {
    let files = await listCurrentDownloadEpisodeFiles(paths, options.targetRoot, options.resourceName, options.selectedEpisodeFiles);
    if (options.reusedIndexes.size && !options.reuseLocalEpisodes) {
      const local = await listLocalEpisodeFiles({ root: options.targetRoot, resourceName: options.resourceName });
      files = [...files.filter(file => !options.reusedIndexes.has(file.index)),
        ...local.filter(file => options.reusedIndexes.has(file.index))].sort((a, b) => a.index - b.index);
    }
    if (options.episodeDownloadNumbers) return files.filter(file => options.episodeDownloadNumbers!.includes(file.index));
    if (options.episodeDownloadLimit !== undefined) return files.filter(file => file.index <= options.episodeDownloadLimit!);
    return files;
  };

  while (Date.now() - startedAt < options.timeoutMs) {
    throwIfAborted(options.signal);
    let localPaths = options.reuseLocalEpisodes ? [] : currentDownloadLocalPaths(
      [options.sourceLocalPath],
      options.targetRoot,
      options.resourceName,
    );
    let assetLocalPaths = currentDownloadLocalPaths(
      [options.assetSourceLocalPath ?? options.sourceLocalPath],
      options.targetRoot,
      options.resourceName,
    );
    let files = await readEpisodes(localPaths);
    const newlyStableFiles: LocalEpisodeFile[] = [];
    for (const file of files) {
      const key = path.resolve(file.file).toLowerCase();
      const signature = `${file.size}:${file.modifiedAtMs}`;
      const previous = stableEpisodeFiles.get(key);
      const current = {
        signature,
        count: previous?.signature === signature ? previous.count + 1 : 1,
        dispatchedSignature: previous?.dispatchedSignature,
      };
      if (
        current.count >= options.stableCompletePolls
        && current.dispatchedSignature !== signature
      ) {
        current.dispatchedSignature = signature;
        newlyStableFiles.push(file);
      }
      stableEpisodeFiles.set(key, current);
    }
    if (newlyStableFiles.length > 0) {
      options.onStableEpisodeFiles?.(newlyStableFiles);
    }
    let complete = !options.requireEpisodeVideos
      || isCompleteEpisodeFileSet(files, options.episodeCount, options.episodeDownloadNumbers);
    let ownership = await listCurrentOwnershipMaterials(
      assetLocalPaths,
      options.targetRoot,
      options.resourceName,
    );
    let rawOwnershipFiles = await listCurrentOwnershipMaterials(
      assetLocalPaths,
      options.targetRoot,
      options.resourceName,
      false,
      true,
    );
    let ownershipSourceFiles = await listCurrentRawOwnershipFiles(
      assetLocalPaths,
      options.targetRoot,
      options.resourceName,
    );
    let ownershipComplete = hasRequiredOwnershipMaterials(ownership, options.ownershipRequirements);
    let posters = options.skipPosterValidation ? [] : await listCurrentPosterImages(assetLocalPaths, options.targetRoot, options.resourceName, options.posterDownload, options.remotePosterFiles);
    let postersComplete = posters.length >= options.requiredPosterImages;
    let aiProductionProofs = await listCurrentAiProductionProofFiles(
      assetLocalPaths,
      options.targetRoot,
      options.resourceName,
    );
    let aiProductionProofsComplete = aiProductionProofs.length >= options.requiredAiProductionProofFiles;
    let metadataFiles = await listCurrentMetadataFiles(
      assetLocalPaths,
      options.targetRoot,
      options.resourceName,
      options.metadataDirectoryNames,
    );
    let metadataComplete = metadataFiles.filter((file) => file.isText).length >= options.requiredMetadataTextFiles
      && metadataFiles.length >= assetRequirements.metadataFiles;
    let signature = `${fileSetSignature(files)}#${ownershipSignature(ownership)}#${rawOwnershipSignature(ownershipSourceFiles)}#${posterSignature(posters)}#${aiProductionProofSignature(aiProductionProofs)}#${metadataSignature(metadataFiles)}`;
    let stableKey = [...localPaths, ...assetLocalPaths].join("|")
      || playletDir(options.targetRoot, options.resourceName);
    let stable = stableSignatures.get(stableKey);
    let nextStable = {
      signature,
      count: complete && ownershipComplete && postersComplete && aiProductionProofsComplete && metadataComplete && stable?.signature === signature
        ? stable.count + 1
        : complete && ownershipComplete && postersComplete && aiProductionProofsComplete && metadataComplete ? 1 : 0,
    };
    stableSignatures.set(stableKey, nextStable);

    const ownershipDirectoryComplete =
      rawOwnershipFiles.length >= assetRequirements.ownershipImages
      && ownershipSourceFiles.length >= assetRequirements.ownershipFiles;
    const posterDownloadComplete = posters.length >= assetRequirements.posterImages;
    const aiProductionProofDownloadComplete =
      aiProductionProofs.length >= assetRequirements.aiProductionProofFiles;
    if (complete && ownershipComplete && ownershipDirectoryComplete && postersComplete && posterDownloadComplete && aiProductionProofsComplete && aiProductionProofDownloadComplete && metadataComplete && nextStable.count >= options.stableCompletePolls) {
      const completedPath = await standardizeCompleteResources({
        preserveProductionSource: options.discoverProofs === "production",
        files,
        // Keep every downloaded proof, including portrait screenshots, when the
        // caller explicitly requests all discovered assets. Temporary sources
        // are cleaned after this step, so excluded images would otherwise vanish.
        ownership: options.requireAllDiscoveredAssets || options.discoverProofs ? rawOwnershipFiles : ownership,
        rawOwnershipFiles: ownershipSourceFiles,
        posters,
        aiProductionProofs,
        metadataFiles,
        ownershipRequirements: options.ownershipRequirements,
        targetRoot: options.targetRoot,
        resourceName: options.resourceName,
        standardizeEpisodeVideos: options.requireEpisodeVideos,
        preserveOtherEpisodes: options.episodeDownloadLimit !== undefined || options.episodeDownloadNumbers !== undefined,
        onLog: options.onLog,
      });
      if (options.mergeOwnershipMaterials) {
        await composeStandardizedOwnershipMaterials({ targetRoot: options.targetRoot, resourceName: options.resourceName, requirements: options.ownershipRequirements });
      }
      return completedPath;
    }

    if (options.getDownloadTaskStatus) {
      let statusReadError: unknown;
      const taskStatus = await options.getDownloadTaskStatus({
        targetName: options.downloadTaskName || options.resourceName,
        targetNames: options.downloadTaskNames,
        expectedDownloadRoot: options.expectedDownloadRoot,
      }).catch(error => { statusReadError = error; return undefined; });

      if (!taskStatus) {
        // Unavailable is not absent: do not resubmit or cancel an unseen transfer.
        throwIfAborted(options.signal);
        missingNativeTaskPolls = 0;
        missingNativeTaskSignature = undefined;
        const downloadRoot = options.expectedDownloadRoot;
        const partial = downloadRoot && !samePath(downloadRoot, options.targetRoot)
          ? await partialDownloadSignature(downloadRoot) : "";
        const observed = signature + "#" + partial;
        const changing = unconfirmedSignature !== undefined && unconfirmedSignature !== observed;
        if (changing) {
          // Keep following a progressing download, bounded by the original deadline.
          lastAdvanceAt = Date.now();
          unavailableNativeTaskPolls = 0;
          options.onLog?.("[video-assets] 本地下载文件仍在变化，继续监测原任务");
        }
        unconfirmedSignature = observed;
        lastStatusError = String(statusReadError ?? "状态为空");
        if (unavailableNativeTaskPolls >= statusRetryLimit) {
          throw new Error(`[download-task-status-unavailable] 已重试查询下载状态 ${statusRetryLimit} 次，仍无法确认网盘进度，已保留原下载。${lastStatusError}`);
        }
        unavailableNativeTaskPolls += 1;
        const nativeStatus = changing ? "本地文件仍在变化，网盘进度暂不可用，10 秒后重查"
          : `网盘进度暂不可用，10 秒后重查（${unavailableNativeTaskPolls}/${statusRetryLimit}）`;
        options.onLog?.(`[video-assets] ${options.resourceName}，${nativeStatus}。原下载已保留。${lastStatusError}`);
        await options.onProgress?.({ phase: "downloading", nativeStatus, speedText: "" });
        await waitWithSignal(Math.min(statusRetryDelayMs, Math.max(0, options.timeoutMs - (Date.now() - startedAt))), options.signal);
        continue;
      } else {
        if (unavailableNativeTaskPolls) options.onLog?.("[video-assets] 网盘进度读取已恢复，继续原下载任务");
        unavailableNativeTaskPolls = 0;
        unconfirmedSignature = undefined;
        lastStatusError = undefined;
      }

      if (taskStatus) {
        if (!taskStatus.completed && (taskStatus.status === "5" || /失败|错误|failed|error/i.test(taskStatus.status ?? ""))) {
          throw new Error(`[download-task-failed] 百度网盘客户端下载失败：${options.resourceName}（状态 ${taskStatus.status}）。请检查素材盘剩余空间及客户端错误提示后重试`);
        }
        localPaths = options.reuseLocalEpisodes ? [] : currentDownloadLocalPaths(
          [options.sourceLocalPath, taskStatus.localPath],
          options.targetRoot,
          options.resourceName,
        );
        assetLocalPaths = currentDownloadLocalPaths(
          [
            options.assetSourceLocalPath,
            taskStatus.localPath ? path.dirname(taskStatus.localPath) : undefined,
          ],
          options.targetRoot,
          options.resourceName,
        );
        files = await readEpisodes(localPaths);
        const bestLocalSummary = episodeFileSummary(files);
        complete = !options.requireEpisodeVideos
          || isCompleteEpisodeFileSet(files, options.episodeCount, options.episodeDownloadNumbers);
        ownership = await listCurrentOwnershipMaterials(
          assetLocalPaths,
          options.targetRoot,
          options.resourceName,
        );
        rawOwnershipFiles = await listCurrentOwnershipMaterials(
          assetLocalPaths,
          options.targetRoot,
          options.resourceName,
          false,
          true,
        );
        ownershipSourceFiles = await listCurrentRawOwnershipFiles(
          assetLocalPaths,
          options.targetRoot,
          options.resourceName,
        );
        ownershipComplete = hasRequiredOwnershipMaterials(ownership, options.ownershipRequirements);
        posters = options.skipPosterValidation ? [] : await listCurrentPosterImages(
          assetLocalPaths,
          options.targetRoot,
          options.resourceName,
          options.posterDownload,
          options.remotePosterFiles,
        );
        postersComplete = posters.length >= options.requiredPosterImages;
        aiProductionProofs = await listCurrentAiProductionProofFiles(
          assetLocalPaths,
          options.targetRoot,
          options.resourceName,
        );
        aiProductionProofsComplete = aiProductionProofs.length >= options.requiredAiProductionProofFiles;
        metadataFiles = await listCurrentMetadataFiles(
          assetLocalPaths,
          options.targetRoot,
          options.resourceName,
          options.metadataDirectoryNames,
        );
        metadataComplete = metadataFiles.filter((file) => file.isText).length >= options.requiredMetadataTextFiles
          && metadataFiles.length >= assetRequirements.metadataFiles;
        signature = `${fileSetSignature(files)}#${ownershipSignature(ownership)}#${rawOwnershipSignature(ownershipSourceFiles)}#${posterSignature(posters)}#${aiProductionProofSignature(aiProductionProofs)}#${metadataSignature(metadataFiles)}`;
        stableKey = [...localPaths, ...assetLocalPaths].join("|")
          || playletDir(options.targetRoot, options.resourceName);
        stable = stableSignatures.get(stableKey);
        nextStable = {
          signature,
          count: complete && ownershipComplete && postersComplete && aiProductionProofsComplete && metadataComplete && stable?.signature === signature
            ? stable.count + 1
            : complete && ownershipComplete && postersComplete && aiProductionProofsComplete && metadataComplete ? 1 : 0,
        };
        stableSignatures.set(stableKey, nextStable);

        let nativeStatus = taskStatus.status ?? "";
        const bytesChanged = taskStatus.finishSize !== undefined && taskStatus.finishSize !== lastNativeBytes;
        const checkLocal = options.requireEpisodeVideos && !complete
          && (!taskStatus.found || (options.noProgressTimeoutMs && !bytesChanged));
        lastNativeBytes = taskStatus.finishSize;
        const root = options.expectedDownloadRoot;
        const partial = checkLocal && root && !samePath(root, options.targetRoot) ? await partialDownloadSignature(root) : "";
        const observed = fileSetSignature(files) + "#" + partial;
        const changed = checkLocal && lastLocalSignature !== undefined && lastLocalSignature !== observed;
        lastLocalSignature = checkLocal ? observed : undefined;
        if (changed) nativeStatus = "本地文件仍在变化，继续核对网盘任务";
        if (changed || bytesChanged) lastAdvanceAt = Date.now();
        if (options.noProgressTimeoutMs && taskStatus.found && !complete
          && Date.now() - lastAdvanceAt >= options.noProgressTimeoutMs) {
          throw new Error(`[NETDISK_NO_PROGRESS] 网盘传输和本地文件连续 ${Math.floor(options.noProgressTimeoutMs / 1000)} 秒未变化，已保留原下载和临时文件`);
        }
        if (taskStatus.found || !options.requireEpisodeVideos || complete) {
          missingNativeTaskSignature = undefined;
          missingNativeTaskPolls = 0;
        } else {
          missingNativeTaskPolls = missingNativeTaskSignature === observed ? missingNativeTaskPolls + 1 : 1;
          missingNativeTaskSignature = observed;
          const reason = taskStatus.status?.includes("历史记录") ? "网盘仅有历史记录" : "网盘传输列表未找到任务";
          if (!changed) nativeStatus = `${reason}，本地识别 ${files.length}/${options.episodeCount} 集，正在核对（${missingNativeTaskPolls}/${missingNativeTaskPollLimit}）`;
          options.onLog?.(`[video-assets] ${options.downloadTaskName || options.resourceName}：${nativeStatus}`);
          if (missingNativeTaskPolls >= missingNativeTaskPollLimit) {
            throw new Error(
              `[download-task-missing] ${reason}，连续${missingNativeTaskPollLimit}次检查均不存在活动下载；`
                + `本地识别${files.length}/${options.episodeCount}集，文件无变化。请重新创建下载任务`,
            );
          }
        }
        const progress = normalizeDownloadProgress(taskStatus.finishSize ?? 0, taskStatus.size);
        await options.onProgress?.({
          phase: "downloading",
          nativeStatus,
          speedText: taskStatus.rate,
          localPath: taskStatus.localPath,
          ...progress,
        });

        if (Date.now() - lastProgressLogAt > 15_000) {
          options.onLog?.(
            `[video-assets] 下载状态：${options.resourceName}` +
              (options.requireEpisodeVideos && bestLocalSummary
                ? ` 本地识别=${bestLocalSummary.count}/${options.episodeCount}集` +
                  (bestLocalSummary.min !== undefined
                    ? `(${bestLocalSummary.min}-${bestLocalSummary.max})`
                    : "")
                : "") +
              ` 权属图片=${ownership.length}/${options.ownershipRequirements.minimumImages ?? 0}` +
              ` 权属原始图片=${rawOwnershipFiles.length}/${assetRequirements.ownershipImages}` +
              ` 权属全部文件=${ownershipSourceFiles.length}/${assetRequirements.ownershipFiles}` +
              ` 权属远端发现=${options.expectedOwnershipImages ?? 0}图/${options.expectedOwnershipFiles ?? 0}文件` +
              ` 海报封面=${posters.length}/${options.requiredPosterImages}` +
              ` AI制作证明=${aiProductionProofs.length}/${options.requiredAiProductionProofFiles}` +
              ` 剧情资料=${metadataFiles.filter((file) => file.isText).length}/${options.requiredMetadataTextFiles}文本，${metadataFiles.length}/${assetRequirements.metadataFiles}全部文件` +
              (taskStatus.rate ? ` ${taskStatus.rate}` : "") +
              (taskStatus.status ? ` status=${taskStatus.status}` : ""),
          );
          lastProgressLogAt = Date.now();
        }

        const ownershipDirectoryComplete =
          rawOwnershipFiles.length >= assetRequirements.ownershipImages
          && ownershipSourceFiles.length >= assetRequirements.ownershipFiles;
        const posterDownloadComplete = posters.length >= assetRequirements.posterImages;
        const aiProductionProofDownloadComplete =
          aiProductionProofs.length >= assetRequirements.aiProductionProofFiles;
        if (taskStatus.completed && complete && ownershipDirectoryComplete && ownershipComplete
          && aiProductionProofDownloadComplete && aiProductionProofsComplete && metadataComplete
          && !posters.length && (!postersComplete || !posterDownloadComplete)) {
          // Episode and image downloads have separate native tasks. Only treat an independently
          // downloaded poster set as finished after its own files have arrived.
          const expected = options.posterDownload;
          const allDelivered = !expected || (await Promise.all(expected.files.map(async item => {
            const info = await stat(downloadedPosterPath(expected.root, item)).catch(() => undefined);
            return info?.isFile() && info.size > 0 && (!item.size || info.size === item.size);
          }))).every(Boolean);
          missingPosterPolls = allDelivered ? missingPosterPolls + 1 : 0;
          if (missingPosterPolls >= completedDownloadStallPollLimit) {
            throw Object.assign(new Error("[poster-download-invalid] 素材已下载，但没有找到可用封面"),
              { _tag: "RemoteMaterialValidationError", material: "poster" });
          }
        } else {
          missingPosterPolls = 0;
        }
        if (taskStatus.completed && options.requireEpisodeVideos && !complete) {
          const currentEpisodeSignature = fileSetSignature(files);
          if (stalledEpisodeSignature === currentEpisodeSignature) {
            stalledEpisodePolls += 1;
          } else {
            stalledEpisodeSignature = currentEpisodeSignature;
            stalledEpisodePolls = 1;
          }

          if (stalledEpisodePolls >= completedDownloadStallPollLimit) {
            const recognizedIndexes = new Set(files.map((file) => file.index));
            const missingIndexes = Array.from(
              { length: options.episodeCount },
              (_, index) => index + 1,
            ).filter((index) => !recognizedIndexes.has(index));
            throw new Error(
              `[local-video-invalid] 百度网盘下载任务已完成，但本地剧集连续${completedDownloadStallPollLimit}次检查无变化：` +
                `期望${options.episodeCount}集，实际识别${recognizedIndexes.size}集` +
                `${missingIndexes.length > 0 ? `，缺少第${missingIndexes.join("、")}集` : ""}。` +
                "请检查百度网盘下载记录及本地文件名后重试",
            );
          }
        } else {
          stalledEpisodeSignature = undefined;
          stalledEpisodePolls = 0;
        }
        if (taskStatus.completed && ownershipDirectoryComplete && !ownershipComplete) {
          throw new Error(
            `百度网盘权属材料筛选后数量不足。至少需要${options.ownershipRequirements.minimumImages ?? 0}张非竖图，实际找到${ownership.length}张；高度大于宽度的图片不会作为权属文件`,
          );
        }
        if (
          (complete && ownershipComplete && ownershipDirectoryComplete && postersComplete && posterDownloadComplete && aiProductionProofsComplete && aiProductionProofDownloadComplete && metadataComplete && nextStable.count >= options.stableCompletePolls)
          || (taskStatus.completed && complete && ownershipComplete && ownershipDirectoryComplete && postersComplete && posterDownloadComplete && aiProductionProofsComplete && aiProductionProofDownloadComplete && metadataComplete)
        ) {
          const completedPath = await standardizeCompleteResources({
            preserveProductionSource: options.discoverProofs === "production",
            files,
            ownership: options.requireAllDiscoveredAssets || options.discoverProofs ? rawOwnershipFiles : ownership,
            rawOwnershipFiles: ownershipSourceFiles,
            posters,
            aiProductionProofs,
            metadataFiles,
            ownershipRequirements: options.ownershipRequirements,
            targetRoot: options.targetRoot,
            resourceName: options.resourceName,
            standardizeEpisodeVideos: options.requireEpisodeVideos,
            preserveOtherEpisodes: options.episodeDownloadLimit !== undefined || options.episodeDownloadNumbers !== undefined,
            onLog: options.onLog,
          });
          if (options.mergeOwnershipMaterials) {
            await composeStandardizedOwnershipMaterials({ targetRoot: options.targetRoot, resourceName: options.resourceName, requirements: options.ownershipRequirements });
          }
          return completedPath;
        }
      }
    }

    await waitWithSignal(options.pollIntervalMs, options.signal);
  }

  if (lastStatusError !== undefined) {
    throw new Error(`[download-task-status-unavailable] 已达下载时限，仍无法确认网盘进度，已保留原下载。${lastStatusError}`);
  }
  for (const root of [options.targetRoot, options.sourceLocalPath].filter(
    (item): item is string => Boolean(item?.trim()),
  )) {
    await logEpisodeDirectoryDetails({
      root,
      resourceName: options.resourceName,
      episodeCount: options.episodeCount,
      reason: "等待下载完成超时",
      onLog: options.onLog,
    });
  }

  throw new Error(
    `等待百度网盘资源下载完成超时（${Math.round(options.timeoutMs / 6_000) / 10}分钟）：` +
      playletDir(options.targetRoot, options.resourceName),
  );
}

export async function ensureBaiduNetdiskEpisodeVideos(
  options: EnsureBaiduNetdiskEpisodeVideosOptions,
): Promise<EnsureBaiduNetdiskEpisodeVideosResult> {
  throwIfAborted(options.signal);
  const downloadDir = options.downloadDir || options.localEpisodeVideoRoot;
  const timeoutMs = options.timeoutMs ?? 60 * 60 * 1000;
  const pollIntervalMs = options.pollIntervalMs ?? 10_000;
  const stableCompletePolls = options.stableCompletePolls ?? 2;
  const downloadEpisodeVideos = options.downloadEpisodeVideos !== false;
  const requireAllDiscoveredAssets = options.downloadAssetMaterials !== false
    && options.requireAllDiscoveredAssets === true;
  const configuredEpisodeCount = Number(options.episodeCount);
  const hasConfiguredEpisodeCount = Number.isInteger(configuredEpisodeCount)
    && configuredEpisodeCount > 0;
  const episodeDownloadLimit = downloadEpisodeVideos && options.episodeDownloadLimit !== undefined
    ? Number(options.episodeDownloadLimit)
    : undefined;
  if (episodeDownloadLimit !== undefined
    && (!Number.isInteger(episodeDownloadLimit) || episodeDownloadLimit <= 0)) {
    throw new Error("仅下载前 X 集的集数必须是正整数");
  }
  const episodeDownloadNumbers = options.episodeDownloadNumbers;
  if (episodeDownloadNumbers !== undefined && (!downloadEpisodeVideos || episodeDownloadLimit !== undefined
    || !Array.isArray(episodeDownloadNumbers) || !episodeDownloadNumbers.length
    || new Set(episodeDownloadNumbers).size !== episodeDownloadNumbers.length
    || episodeDownloadNumbers.some(index => !Number.isSafeInteger(index) || index < 1 || !hasConfiguredEpisodeCount || index > configuredEpisodeCount)))
    throw new Error("按集补传的集号无效，必须在剧集范围内且不能与前 X 集限制同时使用");
  const expectedLocalEpisodeCount = episodeDownloadNumbers?.length ?? (episodeDownloadLimit === undefined
    ? configuredEpisodeCount : Math.min(configuredEpisodeCount, episodeDownloadLimit));
  if (downloadEpisodeVideos && !hasConfiguredEpisodeCount && !options.inferEpisodeCount) {
    throw new Error("剧集数量必须是正整数，或启用自动识别集数")
  }
  const targetLocalPath = playletDir(options.localEpisodeVideoRoot, options.resourceName);
  // Category and count validation happens after every candidate reaches the platform classifier.
  const ownershipRequirements = options.discoverProofs ? {} : options.requiredOwnership ?? {};
  const requiredOwnershipFiles = Math.max(0, options.requiredOwnershipFiles ?? 0);
  const requiredPosterImages = Math.max(0, options.requiredPosterImages ?? 0);
  const requiredAiProductionProofFiles = Math.max(0, options.requiredAiProductionProofFiles ?? 0);
  const requiredMetadataTextFiles = Math.max(0, options.requiredMetadataTextFiles ?? 0);
  const existingEpisodes = await listLocalEpisodeFiles({
    root: options.localEpisodeVideoRoot,
    resourceName: options.resourceName,
  });
  const expectedExistingEpisodes = episodeDownloadNumbers
    ? existingEpisodes.filter(episode => episodeDownloadNumbers.includes(episode.index))
    : episodeDownloadLimit === undefined ? existingEpisodes
      : existingEpisodes.filter(episode => episode.index <= episodeDownloadLimit);
  const reuseLocalEpisodes = downloadEpisodeVideos && hasConfiguredEpisodeCount
    && isCompleteEpisodeFileSet(expectedExistingEpisodes, expectedLocalEpisodeCount, episodeDownloadNumbers)
    && expectedExistingEpisodes.every(file => file.size > 0);
  const submitEpisodeDownload = downloadEpisodeVideos && !reuseLocalEpisodes;
  const uniqueIndexes = new Set<number>();
  const ambiguousIndexes = new Set<number>();
  for (const file of expectedExistingEpisodes) {
    if (uniqueIndexes.has(file.index)) ambiguousIndexes.add(file.index);
    uniqueIndexes.add(file.index);
  }
  const reusableIndexes = [...uniqueIndexes].filter(index => !ambiguousIndexes.has(index));
  const existingOwnership = await listLocalOwnershipMaterials({
    root: options.localEpisodeVideoRoot,
    resourceName: options.resourceName,
  });
  const existingJianyingOwnershipCount = existingOwnership.filter((material) => (
    classifyOwnershipProjectProofName(`${material.file}/${material.name}`) === "jianying"
  )).length;
  const existingRawOwnershipFiles = await listCurrentRawOwnershipFiles(
    [targetLocalPath],
    options.localEpisodeVideoRoot,
    options.resourceName,
  );
  let existingPosters = options.skipPosterValidation ? [] : await listLocalPosterImages({
    root: options.localEpisodeVideoRoot,
    resourceName: options.resourceName,
  });
  if (requiredPosterImages > 0) {
    existingPosters = (await Promise.all(existingPosters.map(async file => {
      try { await sharp(file.file).stats(); return file; } catch { return undefined; }
    }))).filter((file): file is LocalPosterImageFile => Boolean(file));
  }
  const existingAiProductionProofs = await listLocalAiProductionProofFiles({
    root: options.localEpisodeVideoRoot,
    resourceName: options.resourceName,
  });
  const existingMetadataFiles = await listCurrentMetadataFiles(
    [],
    options.localEpisodeVideoRoot,
    options.resourceName,
  );

  if (
    !options.forceAssetDownload
    // Local minimum counts cannot prove that every remote asset is present.
    && !requireAllDiscoveredAssets && !options.discoverProofs
    && (!downloadEpisodeVideos || reuseLocalEpisodes)
    && hasRequiredOwnershipMaterials(existingOwnership, ownershipRequirements)
    && existingRawOwnershipFiles.length >= requiredOwnershipFiles
    && existingPosters.length >= requiredPosterImages
    && existingAiProductionProofs.length >= requiredAiProductionProofFiles
    && existingMetadataFiles.filter((file) => file.isText).length >= requiredMetadataTextFiles
  ) {
    if (options.mergeOwnershipMaterials) {
      await composeStandardizedOwnershipMaterials({ targetRoot: options.localEpisodeVideoRoot, resourceName: options.resourceName, requirements: ownershipRequirements });
    }
    await options.onProgress?.({
      phase: "existing-complete",
      localPath: targetLocalPath,
      skippedExisting: true,
      progressPercent: 100,
    });
    return {
      localPath: targetLocalPath,
      episodeCount: downloadEpisodeVideos ? expectedLocalEpisodeCount : 0,
      skippedExisting: true,
      completed: true,
    };
  }

  if (reuseLocalEpisodes) {
    options.onLog?.(`[video-assets] 已复用本地 ${expectedLocalEpisodeCount} 集正片，仅核对配套素材：${targetLocalPath}`);
  } else if (downloadEpisodeVideos && hasConfiguredEpisodeCount) {
    await logEpisodeDirectoryDetails({
      root: options.localEpisodeVideoRoot,
      resourceName: options.resourceName,
      episodeCount: expectedLocalEpisodeCount,
      reason: "启动前未发现完整文件",
      onLog: options.onLog,
    });
  }
  await options.onProgress?.({ phase: "scan", localPath: targetLocalPath });

  const result = await abortable(options.downloadShare({
    shareText: options.shareText,
    resourceName: options.resourceName,
    expectedEpisodeCount: submitEpisodeDownload && hasConfiguredEpisodeCount ? configuredEpisodeCount : undefined,
    episodeDownloadLimit: submitEpisodeDownload ? episodeDownloadLimit : undefined,
    episodeDownloadNumbers: submitEpisodeDownload ? episodeDownloadNumbers : undefined,
    localEpisodeIndexes: submitEpisodeDownload ? reusableIndexes : undefined,
    inferEpisodeCount: !reuseLocalEpisodes && options.inferEpisodeCount === true,
    expectedOwnershipCounts: {
      minimumImages: Math.max(
        0,
        (ownershipRequirements.minimumImages ?? 0) - existingOwnership.length,
      ),
      minimumJianyingImages: Math.max(
        0,
        (ownershipRequirements.minimumJianyingImages ?? 0) - existingJianyingOwnershipCount,
      ),
    },
    expectedOwnershipFiles: Math.max(
      0,
      requiredOwnershipFiles - existingRawOwnershipFiles.length,
    ),
    expectedPosterImages: Math.max(0, requiredPosterImages - existingPosters.length),
    expectedAiProductionProofFiles: Math.max(
      0,
      requiredAiProductionProofFiles - existingAiProductionProofs.length,
    ),
    expectedMetadataTextFiles: Math.max(
      0,
      requiredMetadataTextFiles - existingMetadataFiles.filter((file) => file.isText).length,
    ),
    downloadEpisodeVideos: submitEpisodeDownload,
    downloadAssetMaterials: options.downloadAssetMaterials,
    discoverProofs: options.discoverProofs,
    requireAllDiscoveredAssets,
    downloadDir,
  }), options.signal);
  throwIfAborted(options.signal);

  const resolvedEpisodeCount = hasConfiguredEpisodeCount
    ? configuredEpisodeCount
    : Number(result.inferredEpisodeCount);
  if (
    downloadEpisodeVideos
    && (!Number.isInteger(resolvedEpisodeCount) || resolvedEpisodeCount <= 0)
  ) {
    throw new Error("百度网盘资源检查完成，但未能确定有效总集数")
  }

  const downloadEpisodeCount = episodeDownloadNumbers?.length ?? (episodeDownloadLimit === undefined
    ? resolvedEpisodeCount : Math.min(resolvedEpisodeCount, episodeDownloadLimit));

  const reusedIndexes = new Set(result.reusedEpisodeIndexes);
  const useLocalEpisodeSource = reuseLocalEpisodes || (reusedIndexes.size > 0 && reusedIndexes.size === downloadEpisodeCount);
  const trackEpisodeTasks = submitEpisodeDownload && !useLocalEpisodeSource
    && (result.episodeTaskNames !== undefined || episodeDownloadLimit !== undefined || episodeDownloadNumbers !== undefined);
  await options.onProgress?.({
    phase: "download-submitted",
    localPath: result.localPath,
    downloadRoot: result.downloadRoot,
    skippedExisting: result.skippedExisting,
  });

  let completedPath: string;
  try {
    completedPath = await waitForCompleteLocalEpisodeVideos({
      skipPosterValidation: options.skipPosterValidation,
      posterDownload: options.skipPosterValidation ? undefined : result.posterDownload,
      remotePosterFiles: result.remotePosters?.files,
      targetRoot: options.localEpisodeVideoRoot,
      // The ownership directory is downloaded alongside the selected video directory;
      // scan the download root as well so both materials are standardized together.
      reuseLocalEpisodes: useLocalEpisodeSource,
      reusedIndexes,
      sourceLocalPath: result.localPath ?? result.downloadRoot ?? options.sourceLocalPath,
      assetSourceLocalPath: result.localPath
        ? path.dirname(result.localPath)
        : result.downloadRoot ?? options.sourceLocalPath,
      resourceName: options.resourceName,
      downloadTaskName: result.share.name || options.downloadTaskName || options.resourceName,
      downloadTaskNames: trackEpisodeTasks ? result.episodeTaskNames ?? result.remoteVideos?.files.map(file => file.name) : undefined,
      expectedDownloadRoot: result.downloadRoot ?? options.downloadDir,
      expectedOwnershipImages: result.expectedOwnershipImages,
      expectedOwnershipFiles: result.expectedOwnershipFiles,
      expectedPosterImages: options.skipPosterValidation ? 0 : result.expectedPosterImages,
      expectedAiProductionProofFiles: result.expectedAiProductionProofFiles,
      expectedMetadataFiles: result.expectedMetadataFiles,
      metadataDirectoryNames: result.remoteMetadata?.roots
        .map((root) => path.basename(root.path))
        .filter(Boolean),
      discoverProofs: options.discoverProofs,
      requireAllDiscoveredAssets,
      episodeCount: downloadEpisodeVideos ? downloadEpisodeCount : 0,
      episodeDownloadLimit,
      episodeDownloadNumbers,
      requireEpisodeVideos: downloadEpisodeVideos,
      ownershipRequirements,
      requiredOwnershipFiles,
      requiredPosterImages,
      requiredAiProductionProofFiles,
      requiredMetadataTextFiles,
      mergeOwnershipMaterials: options.mergeOwnershipMaterials,
      timeoutMs,
      noProgressTimeoutMs: options.noProgressTimeoutMs,
      pollIntervalMs,
      stableCompletePolls,
      selectedEpisodeFiles: !useLocalEpisodeSource && submitEpisodeDownload && (result.remoteVideos?.aiSelectionApplied || result.episodeTaskNames !== undefined)
        ? result.remoteVideos?.files
        : undefined,
      signal: options.signal,
      getDownloadTaskStatus: options.getDownloadTaskStatus,
      onStableEpisodeFiles: options.onStableEpisodeFiles,
      onProgress: options.onProgress,
      onLog: options.onLog,
    });
  } catch (error) {
    if (options.signal?.aborted && options.cancelDownloadTask) {
      await options.cancelDownloadTask({
        targetName: result.posterDownload?.files[0]?.name || result.share.name || options.downloadTaskName || options.resourceName,
        downloadRoot: result.posterDownload?.root ?? result.downloadRoot,
      }).catch(() => undefined);
    }
    throw error;
  }

  // Native transfers are asynchronous. Wait for each original, including same-named
  // files from different folders, before making candidates available for classification.
  const pending = new Set(result.productionImageDownloads);
  const imageDeadline = Date.now() + timeoutMs;
  while (pending.size) {
    throwIfAborted(options.signal);
    for (const image of pending) {
      const info = await stat(image.file).catch(() => undefined);
      if (!info?.isFile() || info.size !== image.size || !info.size) continue;
      const relativeKey = createHash("sha256").update(image.relative).digest("hex");
      const target = path.join(targetLocalPath, "工程图片候选", relativeKey, path.basename(image.file));
      await mkdir(path.dirname(target), { recursive: true });
      if (path.resolve(target) !== path.resolve(image.file)) {
        const temporary = target + "." + randomUUID() + ".part";
        try {
          await copyFile(image.file, temporary);
          await rename(temporary, target);
        } finally {
          await rm(temporary, { force: true });
        }
      }
      pending.delete(image);
    }
    if (!pending.size) break;
    if (Date.now() >= imageDeadline) throw new Error(`工程候选图片尚未下载完整：${[...pending].slice(0, 3).map(image => image.relative).join("、")}`);
    await waitWithSignal(pollIntervalMs, options.signal);
  }

  await options.onProgress?.({
    phase: "standardized",
    localPath: completedPath,
    progressPercent: 100,
  });

  return {
    localPath: completedPath,
    episodeCount: downloadEpisodeVideos ? downloadEpisodeCount : 0,
    skippedExisting: result.skippedExisting,
    completed: true,
  };
}
