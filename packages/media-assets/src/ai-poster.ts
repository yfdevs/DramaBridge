import { AI_POSTER_PROMPT_VERSION, buildMissingPosterPrompt } from "@dramabridge/platform-prompts";
import type { DramaAiClient } from "@dramabridge/ai";
import { safeFileName } from "@dramabridge/file-utils";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extractRandomVideoFrames } from "./video-transcode.js";
import path from "node:path";
import sharp from "sharp";

export { buildMissingPosterPrompt };

const activeGenerations = new Map<string, Promise<AiPosterResult>>();

export type EnsureAiPosterOptions = {
  client: DramaAiClient;
  model: string;
  localMaterialRoot: string;
  resourceName: string;
  title: string;
  summary?: string;
  firstEpisodeFile?: string;
  signal?: AbortSignal;
  referenceImages?: readonly string[];
  landscapeReferenceFile?: string;
  retryAttempts?: number;
  onLog?: (message: string) => void;
};

export type AiPosterResult = {
  cacheKey: string;
  file: string;
  height: number;
  reused: boolean;
  size: number;
  width: number;
};

type AiPosterMetadata = {
  cacheKey: string;
  fileName: string;
  model: string;
  promptVersion: string;
};

function nonEmpty(value: string, code: string) {
  const normalized = value.trim();
  if (!normalized) throw new Error(code);
  return normalized;
}

function posterCacheKey(options: {
  model: string;
  title: string;
  summary: string;
  referenceImages?: readonly string[];
  episodeIdentity?: string;
  landscapeDigest?: string;
}) {
  return createHash("sha256")
    .update(JSON.stringify({
      model: options.model,
      episodeIdentity: options.episodeIdentity,
      landscapeDigest: options.landscapeDigest,
      promptVersion: AI_POSTER_PROMPT_VERSION,
      summary: options.summary,
      title: options.title,
      referenceImages: options.referenceImages?.map((file) => path.resolve(file).toLowerCase()) ?? [],
    }))
    .digest("hex");
}

async function reusablePoster(
  posterDirectory: string,
  fileBaseName: string,
  metadataFile: string,
  cacheKey: string,
): Promise<AiPosterResult | undefined> {
  try {
    const metadata = JSON.parse(await readFile(metadataFile, "utf8")) as Partial<AiPosterMetadata>;
    if (
      metadata.cacheKey !== cacheKey
      || !metadata.fileName
      || path.basename(metadata.fileName) !== metadata.fileName
      || !metadata.fileName.startsWith(`${fileBaseName}.`)
    ) {
      return undefined;
    }
    const file = path.join(posterDirectory, metadata.fileName);
    const fileStat = await stat(file);
    if (!fileStat.isFile() || fileStat.size <= 0) return undefined;
    const imageMetadata = await sharp(file).metadata();
    if (!imageMetadata.width || !imageMetadata.height) return undefined;
    return {
      cacheKey,
      file,
      height: imageMetadata.height,
      reused: true,
      size: fileStat.size,
      width: imageMetadata.width,
    };
  } catch {
    return undefined;
  }
}

async function prepareGeneratedSource(source: Uint8Array) {
  const data = Buffer.from(source);
  const metadata = await sharp(data).metadata();
  if (!metadata.width || !metadata.height) throw new Error("AI_POSTER_IMAGE_INVALID");
  const extension = metadata.format === "jpeg"
    ? ".jpg"
    : metadata.format === "png"
      ? ".png"
      : metadata.format === "webp"
        ? ".webp"
        : undefined;
  if (extension) {
    return { data, extension, height: metadata.height, width: metadata.width };
  }

  const converted = await sharp(data).png().toBuffer({ resolveWithObject: true });
  return {
    data: converted.data,
    extension: ".png",
    height: converted.info.height,
    width: converted.info.width,
  };
}

async function generatePoster(options: EnsureAiPosterOptions, cacheKey: string): Promise<AiPosterResult> {
  const model = nonEmpty(options.model, "DRAMA_AI_IMAGE_MODEL_REQUIRED");
  const resourceName = nonEmpty(options.resourceName, "AI_POSTER_RESOURCE_NAME_REQUIRED");
  const title = nonEmpty(options.title, "AI_POSTER_TITLE_REQUIRED");
  const summary = options.summary?.trim() ?? "";
  const localMaterialRoot = nonEmpty(options.localMaterialRoot, "AI_POSTER_LOCAL_ROOT_REQUIRED");
  const posterDirectory = path.join(localMaterialRoot, resourceName, "海报封面");
  const fileBaseName = `${safeFileName(resourceName, { fallback: "短剧", replacement: " " })} - AI海报`;
  const metadataFile = path.join(posterDirectory, `${fileBaseName}.json`);
  const cached = await reusablePoster(posterDirectory, fileBaseName, metadataFile, cacheKey);
  if (cached) {
    options.onLog?.(`复用已生成的 AI 海报：${cached.file}`);
    return cached;
  }

  let frameDir: string | undefined;
  let source: Uint8Array;
  try {
    let frames = options.referenceImages?.filter(file => file.trim()) ?? [];
    if (options.firstEpisodeFile) {
      frameDir = await mkdtemp(path.join(tmpdir(), "drama-poster-frames-"));
      try {
        frames = (await extractRandomVideoFrames({
          inputFile: options.firstEpisodeFile, outputDir: frameDir, count: summary ? 3 : 5,
          onLog: options.onLog, signal: options.signal,
        })).files;
      } catch (error) {
        options.signal?.throwIfAborted();
        if (!options.landscapeReferenceFile) throw error;
        options.onLog?.("第一集抽帧失败，继续使用横图生成竖封面");
      }
    }
    source = await requestImage(frames);
    options.signal?.throwIfAborted();
  } finally {
    if (frameDir) await rm(frameDir, { recursive: true, force: true });
  }

  async function requestImage(frames: string[]) {
    const referenceImages = options.landscapeReferenceFile ? [options.landscapeReferenceFile, ...frames] : frames;
    const generationAttempts = Math.max(
      1,
      Math.min(11, Math.floor(options.retryAttempts ?? 3) + 1),
    );
    let source: Uint8Array | undefined;
    let lastError: unknown;
    for (let attempt = 1; attempt <= generationAttempts; attempt += 1) {
      options.signal?.throwIfAborted();
      options.onLog?.(
        `正在使用 ${model} 生成 AI 封面源图（${attempt}/${generationAttempts}）`,
      );
      try {
        const generated = await options.client.generateImage({
          signal: options.signal,
          model,
          prompt: buildMissingPosterPrompt(title, summary, frames.length, Boolean(options.landscapeReferenceFile)),
          ...(options.landscapeReferenceFile ? { size: "1440x2560" } : {}),
          ...(referenceImages.length > 0
            ? { referenceImages: referenceImages.map((file) => ({ type: "file" as const, path: file })) }
            : {}),
          watermark: false,
        });
        source = generated.images[0]?.data;
        if (!source?.length) throw new Error("AI_POSTER_IMAGE_EMPTY");
        if (options.landscapeReferenceFile) {
          const dimensions = (await sharp(source).metadata()).autoOrient;
          if (!dimensions || dimensions.width >= dimensions.height) throw new Error("AI 未返回竖版封面");
        }
        break;
      } catch (error) {
        source = undefined;
        lastError = error;
        options.onLog?.(
          `AI 封面源图生成失败（${attempt}/${generationAttempts}）：` +
            (error instanceof Error ? error.message : String(error)),
        );
      }
    }
    if (!source?.length) {
      throw Object.assign(new Error("AI_POSTER_GENERATION_FAILED"), { cause: lastError });
    }

    return source;
  }

  const prepared = await prepareGeneratedSource(source);
  const file = path.join(posterDirectory, `${fileBaseName}${prepared.extension}`);
  await mkdir(posterDirectory, { recursive: true });
  const nonce = `${process.pid}-${Date.now()}-${cacheKey.slice(0, 8)}`;
  const temporaryFile = path.join(posterDirectory, `.${fileBaseName}.${nonce}.tmp`);
  const temporaryMetadataFile = path.join(posterDirectory, `.${fileBaseName}.${nonce}.tmp.json`);
  try {
    await writeFile(temporaryFile, prepared.data);
    await writeFile(temporaryMetadataFile, JSON.stringify({
      cacheKey,
      fileName: path.basename(file),
      model,
      promptVersion: AI_POSTER_PROMPT_VERSION,
    } satisfies AiPosterMetadata, null, 2));
    await Promise.all([".jpg", ".jpeg", ".png", ".webp", ".bmp"].map((extension) =>
      rm(path.join(posterDirectory, `${fileBaseName}${extension}`), { force: true })));
    await rename(temporaryFile, file);
    await rm(metadataFile, { force: true });
    await rename(temporaryMetadataFile, metadataFile);
  } finally {
    await Promise.all([
      rm(temporaryFile, { force: true }),
      rm(temporaryMetadataFile, { force: true }),
    ]);
  }

  options.onLog?.(`AI 海报已生成：${file}`);
  return {
    cacheKey,
    file,
    height: prepared.height,
    reused: false,
    size: prepared.data.length,
    width: prepared.width,
  };
}

export async function ensureAiPoster(options: EnsureAiPosterOptions) {
  const episode = options.firstEpisodeFile ? await stat(options.firstEpisodeFile) : undefined;
  const cacheKey = posterCacheKey({
    model: options.model.trim(),
    summary: options.summary?.trim() ?? "",
    title: options.title.trim(),
    referenceImages: options.referenceImages,
    landscapeDigest: options.landscapeReferenceFile
      ? createHash("sha256").update(await readFile(options.landscapeReferenceFile)).digest("hex") : undefined,
    episodeIdentity: episode && JSON.stringify([path.resolve(options.firstEpisodeFile!), episode.size, episode.mtimeMs]),
  });
  const key = [path.resolve(options.localMaterialRoot, options.resourceName).toLowerCase(), cacheKey].join(":");
  const active = activeGenerations.get(key);
  if (active) return active;

  const operation = generatePoster(options, cacheKey).finally(() => {
    activeGenerations.delete(key);
  });
  activeGenerations.set(key, operation);
  return operation;
}
