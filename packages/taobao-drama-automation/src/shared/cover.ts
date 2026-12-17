import { assetPaths, coverPath } from "@dramabridge/file-utils";
import { buildTaobaoCollectionCoverPrompt, taobaoCoverPromptVersion } from "@dramabridge/platform-prompts";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareCroppedImageVariant, readImageDimensions } from "@dramabridge/media-assets";
import { TAOBAO_DRAMA_COVER_HEIGHT, TAOBAO_DRAMA_COVER_WIDTH } from "./constants.js";
import { findTaobaoSourcePoster } from "./local-materials.js";
import { log } from "./logger.js";
import type {
  TaobaoBatchUploadTask,
  TaobaoCollectionMetadata,
  TaobaoDramaRuntimeOptions,
} from "./types.js";

async function downloadSourceCover(url: string, outputDir: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`TAOBAO_DRAMA_COVER_DOWNLOAD_FAILED: status=${response.status}`);
  const file = path.join(outputDir, "source-cover");
  await mkdir(outputDir, { recursive: true });
  await writeFile(file, Buffer.from(await response.arrayBuffer()));
  return file;
}

export async function prepareTaobaoCollectionCover(
  task: TaobaoBatchUploadTask,
  metadata: TaobaoCollectionMetadata,
  options: TaobaoDramaRuntimeOptions,
) {
  if (!options.aiClientFactory) throw new Error("TAOBAO_DRAMA_AI_CLIENT_REQUIRED");
  if (!options.aiImageModel?.trim()) throw new Error("DRAMA_AI_IMAGE_MODEL_REQUIRED");
  const sourceDir = path.join(assetPaths(options.assetDownloadDir?.trim() || os.tmpdir()).downloads, "covers", task.id);
  const sourceFile = task.sourceCoverFile
    ?? (task.sourceCoverUrl ? await downloadSourceCover(task.sourceCoverUrl, sourceDir) : undefined)
    ?? await findTaobaoSourcePoster(task, options);
  const source = sourceFile ? await readFile(sourceFile) : Buffer.from("text-only-cover");
  const cacheKey = createHash("sha256")
    .update(source)
    .update(options.aiImageModel)
    .update(taobaoCoverPromptVersion)
    .update(metadata.title)
    .update(metadata.summary)
    .digest("hex")
    .slice(0, 24);
  const outputDir = path.join(
    assetPaths(options.assetDownloadDir?.trim() || os.tmpdir()).generatedCovers,
    cacheKey,
  );
  const size = `${TAOBAO_DRAMA_COVER_WIDTH}x${TAOBAO_DRAMA_COVER_HEIGHT}`;
  const output = coverPath(outputDir, { width: TAOBAO_DRAMA_COVER_WIDTH, height: TAOBAO_DRAMA_COVER_HEIGHT }, `taobao-cover-${size}.jpg`);
  const cachedDimensions = await readImageDimensions(output).catch(() => undefined);
  if (cachedDimensions?.width === TAOBAO_DRAMA_COVER_WIDTH && cachedDimensions.height === TAOBAO_DRAMA_COVER_HEIGHT) {
    return output;
  }
  await mkdir(outputDir, { recursive: true });

  const attempts = Math.max(
    1,
    Math.min(11, Math.floor(options.aiCoverGenerationRetryAttempts ?? 3) + 1),
  );
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const temporary = path.join(outputDir, `.generated-${process.pid}-${Date.now()}-${attempt}`);
    try {
      log(options, `[taobao-drama] 正在生成淘宝 3:4 合集封面（${size}，保留裁剪余量）：${attempt}/${attempts}`);
      const generated = await options.aiClientFactory().generateImage({
        model: options.aiImageModel,
        referenceImages: sourceFile ? [{ type: "file", path: sourceFile }] : undefined,
        size,
        watermark: false,
        prompt: buildTaobaoCollectionCoverPrompt({
          title: metadata.title,
          summary: metadata.summary,
          hasReference: Boolean(sourceFile),
        }),
      });
      const image = generated.images[0];
      if (!image?.data.length) throw new Error("TAOBAO_DRAMA_AI_COVER_RESPONSE_MISSING");
      await writeFile(temporary, Buffer.from(image.data));
      const prepared = await prepareCroppedImageVariant({
        inputFile: temporary,
        outputFile: output,
        width: TAOBAO_DRAMA_COVER_WIDTH,
        height: TAOBAO_DRAMA_COVER_HEIGHT,
        jpegQuality: 92,
        maxFileBytes: 9_500_000,
        onLog: (message) => log(options, `[taobao-drama] ${message}`),
      });
      return prepared.file;
    } catch (error) {
      lastError = error;
      await rm(output, { force: true }).catch(() => undefined);
      log(options, `[taobao-drama] AI 合集封面生成失败：${attempt}/${attempts} ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
  throw Object.assign(new Error("TAOBAO_DRAMA_AI_COVER_GENERATION_FAILED"), { cause: lastError });
}
