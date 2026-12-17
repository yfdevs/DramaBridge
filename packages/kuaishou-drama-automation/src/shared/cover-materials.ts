import { assetPaths, coverPath, writeJsonAtomic } from "@dramabridge/file-utils";
import {
  buildKuaishouCounterpartCoverPrompt,
  buildKuaishouTextlessVariantCoverPrompt,
  kuaishouCoverPromptVersion,
  kuaishouTextlessPromptVersion,
} from "@dramabridge/platform-prompts";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  prepareContainedImageVariant,
  readImageDimensions,
  type LocalPosterImageFile,
} from "@dramabridge/media-assets";

import { downloadRemoteAsset } from "../automation/upload/remote-assets.js";
import { log } from "../automation/browser-session.js";
import type {
  KuaishouDramaPublishType,
  KuaishouDramaRuntimeOptions,
  KuaishouDramaTaskConfig,
} from "./types.js";
import {
  resolveKuaishouAdVersionCount,
  resolveKuaishouAdVersionTitles,
} from "./types.js";

export { buildKuaishouCounterpartCoverPrompt, buildKuaishouTextlessVariantCoverPrompt };

export const KUAISHOU_DRAMA_COVER_SIZE = {
  width: 2_208,
  height: 1_376,
} as const;

export const KUAISHOU_EPISODE_COVER_SIZE = {
  width: 1_792,
  height: 2_400,
} as const;

type KuaishouCoverKind = "drama" | "episode";
type KuaishouTextlessVariant = number;
type KuaishouTextlessVariantKind = `ad-unlock-${number}`;

export function listKuaishouTextlessVariantKinds(
  config: Pick<KuaishouDramaTaskConfig, "adVersionCount" | "publishType">
    | KuaishouDramaPublishType
    | undefined,
) {
  const adVersionCount = resolveKuaishouAdVersionCount(
    typeof config === "object" ? config : { publishType: config },
  );
  return Array.from(
    { length: Math.max(0, adVersionCount - 1) },
    (_, index): KuaishouTextlessVariantKind => `ad-unlock-${index + 2}`,
  );
}

function isTextlessVariantKind(value: string | undefined): value is KuaishouTextlessVariantKind {
  if (!value) return false;
  const match = /^ad-unlock-(\d+)$/.exec(value);
  return Boolean(match && Number(match[1]) >= 2);
}

const normalizationVersion = "kuaishou-cover-contain-v1";
const maximumFileBytes = 9_500_000;
const activeGenerations = new Map<string, Promise<string>>();

const coverDetails = {
  drama: {
    label: "短剧横版封面",
    outputName: "kuaishou-drama-cover-2208x1376.jpg",
    target: KUAISHOU_DRAMA_COVER_SIZE,
  },
  episode: {
    label: "单集竖版封面",
    outputName: "kuaishou-episode-cover-1792x2400.jpg",
    target: KUAISHOU_EPISODE_COVER_SIZE,
  },
} as const;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function isPreparedCover(file: string, kind: KuaishouCoverKind) {
  const fileStat = await stat(file).catch(() => undefined);
  if (!fileStat?.isFile() || fileStat.size <= 0 || fileStat.size > maximumFileBytes) return false;
  const dimensions = await readImageDimensions(file).catch(() => undefined);
  const target = coverDetails[kind].target;
  return dimensions?.width === target.width && dimensions.height === target.height;
}

export function selectKuaishouCoverSources(posters: readonly LocalPosterImageFile[]) {
  const landscape = posters.find((poster) =>
    poster.width !== undefined && poster.height !== undefined && poster.width > poster.height
  );
  const portrait = posters.find((poster) =>
    poster.width !== undefined && poster.height !== undefined && poster.height > poster.width
  );
  return {
    landscape,
    portrait,
    fallback: portrait ?? landscape ?? posters[0],
  };
}

async function normalizedCoverCacheKey(sourceFile: string, kind: KuaishouCoverKind) {
  return createHash("sha256")
    .update(await readFile(sourceFile))
    .update(kind)
    .update(normalizationVersion)
    .digest("hex")
    .slice(0, 24);
}

async function prepareExistingCover(
  sourceFile: string,
  kind: KuaishouCoverKind,
  options: KuaishouDramaRuntimeOptions,
) {
  const outputRoot = options.assetDownloadDir?.trim();
  if (!outputRoot) throw new Error("KUAISHOU_DRAMA_COVER_OUTPUT_DIR_REQUIRED");
  const cacheKey = await normalizedCoverCacheKey(sourceFile, kind);
  const output = coverPath(path.join(assetPaths(outputRoot).covers, cacheKey), coverDetails[kind].target, coverDetails[kind].outputName);
  if (await isPreparedCover(output, kind)) {
    log(options, `[kuaishou-drama] reused prepared ${kind} cover: ${output}`);
    return output;
  }
  const target = coverDetails[kind].target;
  await prepareContainedImageVariant({
    inputFile: sourceFile,
    outputFile: output,
    ...target,
    jpegQuality: 92,
    maxFileBytes: maximumFileBytes,
    onLog: (message) => log(options, message),
  });
  return output;
}

async function generatedCoverCacheKey(options: {
  sourceFile: string;
  kind: KuaishouCoverKind;
  title: string;
  model: string;
  prompt: string;
  textlessVariant?: number;
}) {
  return createHash("sha256")
    .update(await readFile(options.sourceFile))
    .update(options.kind)
    .update(options.title)
    .update(options.model)
    .update(options.textlessVariant ? kuaishouTextlessPromptVersion : kuaishouCoverPromptVersion)
    .update(options.textlessVariant ? String(options.textlessVariant) : "")
    .update(options.prompt)
    .digest("hex")
    .slice(0, 24);
}

async function isUsableGeneratedCover(options: {
  output: string;
  metadataFile: string;
  cacheKey: string;
  kind: KuaishouCoverKind;
}) {
  if (!await isPreparedCover(options.output, options.kind)) return false;
  const metadata = await readFile(options.metadataFile, "utf8")
    .then((content) => JSON.parse(content) as {
      cacheKey?: unknown;
      generationComplete?: unknown;
      validation?: { passed?: unknown };
    })
    .catch(() => undefined);
  // Accept both new generation-only metadata and previously accepted covers.
  return metadata?.cacheKey === options.cacheKey &&
    (metadata.generationComplete === true || metadata.validation?.passed === true);
}

async function generateMissingCover(options: {
  sourceFile: string;
  sourceKind: "landscape" | "portrait" | "generic";
  kind: KuaishouCoverKind;
  title: string;
  textlessVariant?: KuaishouTextlessVariant;
  summary?: string;
  runtime: KuaishouDramaRuntimeOptions;
}) {
  const outputRoot = options.runtime.assetDownloadDir?.trim();
  if (!outputRoot) throw new Error("KUAISHOU_DRAMA_COVER_OUTPUT_DIR_REQUIRED");
  if (!options.runtime.aiClient) throw new Error("DRAMA_AI_API_KEY_REQUIRED");
  const model = options.runtime.aiImageModel?.trim();
  if (!model) throw new Error("DRAMA_AI_IMAGE_MODEL_REQUIRED");

  const prompt = options.textlessVariant
    ? buildKuaishouTextlessVariantCoverPrompt({
        kind: options.kind,
        variant: options.textlessVariant,
        summary: options.summary ?? "",
      })
    : buildKuaishouCounterpartCoverPrompt({
        kind: options.kind,
        title: options.title,
      });
  const cacheKey = await generatedCoverCacheKey({
    sourceFile: options.sourceFile,
    kind: options.kind,
    title: options.title,
    model,
    prompt,
    textlessVariant: options.textlessVariant,
  });
  const cacheDir = path.join(assetPaths(outputRoot).generatedCovers, cacheKey);
  const output = coverPath(cacheDir, coverDetails[options.kind].target, coverDetails[options.kind].outputName);
  const metadataFile = path.join(cacheDir, "generation.json");
  if (await isUsableGeneratedCover({ output, metadataFile, cacheKey, kind: options.kind })) {
    log(options.runtime, `[kuaishou-drama] reused AI ${options.kind} cover cache: ${output}`);
    return output;
  }

  const active = activeGenerations.get(output);
  if (active) return active;
  const operation = (async () => {
    if (await isUsableGeneratedCover({ output, metadataFile, cacheKey, kind: options.kind })) {
      return output;
    }
    await mkdir(cacheDir, { recursive: true });
    const target = coverDetails[options.kind].target;
    const attempts = Math.max(
      1,
      Math.min(11, Math.floor(options.runtime.aiCoverGenerationRetryAttempts ?? 3) + 1),
    );
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      options.runtime.signal?.throwIfAborted();
      const temporarySource = path.join(
        cacheDir,
        `.generated-${options.kind}-${process.pid}-${Date.now()}-${attempt}.image`,
      );
      try {
        log(
          options.runtime,
          `[kuaishou-drama] generating AI ${options.kind} cover: ` +
            `variant=${options.textlessVariant ?? "original"} source=${options.sourceKind} ` +
            `attempt=${attempt}/${attempts} model=${model}`,
        );
        const result = await options.runtime.aiClient!.generateImage({
          signal: options.runtime.signal,
          model,
          prompt,
          referenceImages: [{ type: "file", path: options.sourceFile }],
          size: `${target.width}x${target.height}`,
          watermark: false,
        });
        const generated = result.images[0];
        if (!generated?.data.length) throw new Error("KUAISHOU_DRAMA_AI_COVER_RESPONSE_MISSING");
        await writeFile(temporarySource, Buffer.from(generated.data));
        await prepareContainedImageVariant({
          inputFile: temporarySource,
          outputFile: output,
          ...target,
          jpegQuality: 92,
          maxFileBytes: maximumFileBytes,
          onLog: (message) => log(options.runtime, message),
        });
        if (!await isPreparedCover(output, options.kind)) {
          throw new Error("生成的封面图片无法读取，或尺寸、文件大小不符合上传要求");
        }
        await writeJsonAtomic(metadataFile, {
          cacheKey,
          promptVersion: options.textlessVariant ? kuaishouTextlessPromptVersion : kuaishouCoverPromptVersion,
          sourceFile: options.sourceFile,
          sourceKind: options.sourceKind,
          kind: options.kind,
          title: options.title,
          textlessVariant: options.textlessVariant,
          model: result.model,
          requestId: result.requestId,
          target,
          prompt,
          generationComplete: true,
          createdAt: new Date().toISOString(),
        });
        log(options.runtime, `[kuaishou-drama] AI ${options.kind} cover ready: ${output}`);
        return output;
      } catch (error) {
        lastError = error;
        await rm(output, { force: true }).catch(() => undefined);
        log(
          options.runtime,
          `[kuaishou-drama] AI ${options.kind} cover attempt failed: ` +
            `${attempt}/${attempts} ${errorMessage(error)}`,
        );
      } finally {
        await rm(temporarySource, { force: true }).catch(() => undefined);
      }
    }
    throw Object.assign(
      new Error(
        `KUAISHOU_DRAMA_AI_COVER_GENERATION_FAILED: ` +
          `${options.textlessVariant ? `广告第 ${options.textlessVariant} 版` : "原版"}${coverDetails[options.kind].label}：` +
          errorMessage(lastError),
      ),
      { cause: lastError },
    );
  })().finally(() => {
    activeGenerations.delete(output);
  });
  activeGenerations.set(output, operation);
  return operation;
}

export async function prepareKuaishouDramaCoverFiles(
  task: KuaishouDramaTaskConfig,
  posters: readonly LocalPosterImageFile[],
  options: KuaishouDramaRuntimeOptions,
) {
  const uploaded = async (version: number, kind: KuaishouCoverKind) => {
    const cover = task.uploadedCovers?.find((item) => item.version === version && item.kind === kind);
    if (!cover) return undefined;
    if (!options.assetDownloadDir) throw new Error("KUAISHOU_DRAMA_ASSET_DOWNLOAD_DIR_REQUIRED");
    const key = createHash("sha256").update(cover.url).digest("hex");
    const file = await downloadRemoteAsset(cover.url, { ...options, assetDownloadDir: path.join(assetPaths(options.assetDownloadDir).downloads, "covers", key) }, key, `version ${version} ${kind} cover`);
    return prepareExistingCover(file, kind, options);
  };
  const [uploadedDrama, uploadedEpisode] = await Promise.all([uploaded(1, "drama"), uploaded(1, "episode")]);
  const selected = selectKuaishouCoverSources(posters);
  const fallbackSource = selected.fallback?.file ?? uploadedDrama ?? uploadedEpisode;
  if (!fallbackSource) throw new Error("KUAISHOU_DRAMA_COVER_SOURCE_REQUIRED");

  const dramaCoverPromise = uploadedDrama ?? (selected.landscape
    ? prepareExistingCover(selected.landscape.file, "drama", options)
    : generateMissingCover({
        sourceFile: selected.portrait?.file ?? fallbackSource,
        sourceKind: selected.portrait ? "portrait" : "generic",
        kind: "drama",
        title: task.title,
        runtime: options,
      }));
  const episodeCoverPromise = uploadedEpisode ?? (selected.portrait
    ? prepareExistingCover(selected.portrait.file, "episode", options)
    : generateMissingCover({
        sourceFile: selected.landscape?.file ?? fallbackSource,
        sourceKind: selected.landscape ? "landscape" : "generic",
        kind: "episode",
        title: task.title,
        runtime: options,
      }));
  const [dramaCover, episodeCover] = await Promise.all([
    dramaCoverPromise,
    episodeCoverPromise,
  ]);

  task.localCoverFile = dramaCover;
  task.localEpisodeCoverFile = episodeCover;
  if (resolveKuaishouAdVersionCount(task) > 1) {
    task.localVariantCoverFiles = {};
    const activeVariantKinds = listKuaishouTextlessVariantKinds(task);
    const adVersionTitles = resolveKuaishouAdVersionTitles(task);
    for (const kind of activeVariantKinds) {
      const variant = Number(kind.slice("ad-unlock-".length));
      const title = adVersionTitles[variant - 2];
      if (!title) {
        throw new Error(`KUAISHOU_DRAMA_AD_VARIANT_TITLE_REQUIRED: version=${variant}`);
      }
      const [customDrama, customEpisode] = await Promise.all([uploaded(variant, "drama"), uploaded(variant, "episode")]);
      const generated = await Promise.allSettled([
        customDrama ? Promise.resolve(customDrama) : generateMissingCover({
          sourceFile: selected.landscape?.file ?? fallbackSource,
          sourceKind: selected.landscape ? "landscape" : "generic",
          kind: "drama",
          title,
          textlessVariant: variant,
          summary: task.summary,
          runtime: options,
        }),
        customEpisode ? Promise.resolve(customEpisode) : generateMissingCover({
          sourceFile: selected.portrait?.file ?? fallbackSource,
          sourceKind: selected.portrait ? "portrait" : "generic",
          kind: "episode",
          title,
          textlessVariant: variant,
          summary: task.summary,
          runtime: options,
        }),
      ]);
      const failure = generated.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      const drama = generated[0]!.status === "fulfilled" ? generated[0]!.value : undefined;
      const episode = generated[1]!.status === "fulfilled" ? generated[1]!.value : undefined;
      if (!drama || !episode) throw new Error("KUAISHOU_DRAMA_AI_VARIANT_COVERS_INCOMPLETE");
      task.localVariantCoverFiles[kind] = { drama, episode };
      log(options, `[kuaishou-drama] textless covers ready: variant=${kind} drama=${drama} episode=${episode}`);
    }
  }
  log(
    options,
    `[kuaishou-drama] unified cover files ready: drama=${dramaCover} episode=${episodeCover}`,
  );
  return {
    dramaCover,
    episodeCover,
    landscapeSource: selected.landscape?.file,
    portraitSource: selected.portrait?.file,
  };
}

export function resolveKuaishouDramaCoverFile(task: KuaishouDramaTaskConfig, variant?: string) {
  const file = (isTextlessVariantKind(variant)
    ? task.localVariantCoverFiles?.[variant]?.drama
    : task.localCoverFile)?.trim();
  if (!file) throw new Error("KUAISHOU_DRAMA_LOCAL_COVER_FILE_REQUIRED");
  return file;
}

export function resolveKuaishouEpisodeCoverFile(task: KuaishouDramaTaskConfig, variant?: string) {
  const file = (isTextlessVariantKind(variant)
    ? task.localVariantCoverFiles?.[variant]?.episode
    : task.localEpisodeCoverFile)?.trim();
  if (!file) throw new Error("KUAISHOU_DRAMA_LOCAL_EPISODE_COVER_FILE_REQUIRED");
  return file;
}
