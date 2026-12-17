import { assetPaths, coverPath } from "@dramabridge/file-utils";
import {
  buildIqiyiLandscapeCoverPrompt,
  buildIqiyiCoverReviewPrompts,
  buildIqiyiCoverRetryPrompt,
  iqiyiLandscapePromptVersion,
} from "@dramabridge/platform-prompts";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

import { analyzeImagesAsJson } from "@dramabridge/ai";
import {
  evaluateCommercialPosterTextValidation,
  listClassifiedEngineeringImages,
  selectOwnershipProjectProofFiles,
  listLocalPosterImages,
  validateLocalEpisodeVideos,
} from "@dramabridge/media-assets";
import sharp from "sharp";
import { z } from "zod";

import { resolveIqiyiAsset } from "../automation/remote-assets.js";
import { log } from "./logger.js";
import type {
  ClaimedIqiyiDramaTask,
  IqiyiDramaRuntimeOptions,
} from "./types.js";

export { buildIqiyiLandscapeCoverPrompt };

const iqiyiCoverMaximumBytes = 4_900_000;
const iqiyiProofMaximumBytes = 20 * 1024 * 1024;

const iqiyiLandscapeCoverValidationSchema = z.object({
  titlePresent: z.boolean(),
  titleReadable: z.boolean(),
  titleSeverelyIncorrect: z.boolean(),
  hasProhibitedOverlay: z.boolean(),
  hasClearlyUnrelatedOrGibberishText: z.boolean(),
  detectedTexts: z.array(z.string().trim().max(100)).max(30).default([]),
  blockingIssues: z.array(z.string().trim().max(300)).max(20).default([]),
  warnings: z.array(z.string().trim().max(300)).max(20).default([]),
});
type IqiyiLandscapeCoverValidation = z.infer<typeof iqiyiLandscapeCoverValidationSchema>;

export type PreparedIqiyiMaterials = {
  verticalCover: string;
  horizontalCover: string;
  productionProofFiles: string[];
  copyrightProofFiles: string[];
};

async function validateIqiyiLandscapeCover(
  imageFile: string,
  title: string,
  options: IqiyiDramaRuntimeOptions,
) {
  const completion = await analyzeImagesAsJson(options.aiClient!, {
    images: [{ type: "file", path: imageFile, detail: "high" }],
    ...buildIqiyiCoverReviewPrompts(title),
    maxTokens: 900,
    temperature: 0,
  });
  const validation = iqiyiLandscapeCoverValidationSchema.parse(completion.data);
  return evaluateIqiyiLandscapeCoverValidation(title, validation);
}

export function evaluateIqiyiLandscapeCoverValidation(
  title: string,
  validation: IqiyiLandscapeCoverValidation,
) {
  return evaluateCommercialPosterTextValidation(title, validation);
}

function materialRoot(options: IqiyiDramaRuntimeOptions) {
  const root = options.localMaterialRoot?.trim();
  if (!root) throw new Error("请先配置爱奇艺本地素材根目录");
  return root;
}

async function assertReadable(file: string, label: string) {
  await access(file).catch(() => {
    throw new Error(`[iqiyi-material-invalid] ${label}不存在或不可读取：${file}`);
  });
  return file;
}

async function writeJpegWithinLimit(
  input: string | Buffer,
  output: string,
  width: number | undefined,
  height: number | undefined,
  maximumBytes = iqiyiCoverMaximumBytes,
) {
  let quality = 92;
  let buffer = await sharp(input)
    .rotate()
    .resize(width, height, width && height ? { fit: "cover", position: "attention" } : undefined)
    .jpeg({ chromaSubsampling: "4:4:4", mozjpeg: true, quality })
    .toBuffer();
  while (buffer.length > maximumBytes && quality > 66) {
    quality -= 6;
    buffer = await sharp(input)
      .rotate()
      .resize(width, height, width && height ? { fit: "cover", position: "attention" } : undefined)
      .jpeg({ chromaSubsampling: "4:2:0", mozjpeg: true, quality })
      .toBuffer();
  }
  if (buffer.length > maximumBytes) {
    throw new Error(`[iqiyi-material-invalid] 图片压缩后仍超过 ${maximumBytes} 字节：${output}`);
  }
  await sharp(buffer).toFile(output);
  return output;
}

async function prepareProofFile(
  file: string,
  index: number,
  taskDir: string,
  proof: { label: string; filePrefix: string },
) {
  await assertReadable(file, proof.label);
  const extension = path.extname(file).toLowerCase();
  if (extension === ".pdf" || extension === ".jpg" || extension === ".jpeg" || extension === ".png") {
    const info = await stat(file);
    if (info.size > iqiyiProofMaximumBytes) {
      throw new Error(`[iqiyi-material-invalid] ${proof.label}超过 20MB：${file}`);
    }
    return file;
  }
  if (extension === ".bmp" || extension === ".webp") {
    return writeJpegWithinLimit(
      file,
      path.join(taskDir, `iqiyi-${proof.filePrefix}-${index + 1}.jpg`),
      undefined,
      undefined,
      iqiyiProofMaximumBytes - 100_000,
    );
  }
  throw new Error(`[iqiyi-material-invalid] ${proof.label}仅支持 JPG、PNG 或 PDF：${file}`);
}

async function prepareProofReferences(
  references: string[],
  taskDir: string,
  fallbackCover: string,
  options: IqiyiDramaRuntimeOptions,
) {
  const label = "知识产权声明文件";
  const sources = fillIqiyiProductionProofSources(references, fallbackCover);
  if (sources.length > 20) {
    throw new Error(`[iqiyi-material-invalid] ${label}最多上传 20 个文件，实际 ${sources.length} 个`);
  }
  const resolved = await Promise.all(
    sources.map((reference, index) =>
      resolveIqiyiAsset(reference, options, `production-proof-${index + 1}`)
    ),
  );
  return Promise.all(
    resolved.map((file, index) => prepareProofFile(file, index, taskDir, {
      label,
      filePrefix: "production-proof",
    })),
  );
}

export function fillIqiyiProductionProofSources(
  references: string[],
  fallbackCover: string,
) {
  return references.length > 0 ? references : [fallbackCover];
}

async function prepareCopyrightProofFiles(
  root: string,
  resourceName: string,
  taskDir: string,
  fallbackCover: string,
  options: IqiyiDramaRuntimeOptions,
) {
  log(options, "[iqiyi-drama] preparing copyright proof screenshots");
  const classified = await listClassifiedEngineeringImages({
    root, resourceName, aiClient: options.aiClient, classifyLocally: options.classifyOwnershipLocally,
  });
  let availableFiles = classified.filter(item => item.kind !== "unknown").map(item => item.material.file);
  if (classified.filter(item => item.kind === "jianying").length >= 2 &&
      classified.filter(item => item.kind === "juchuang").length >= 2) {
    availableFiles = selectOwnershipProjectProofFiles(classified, 2).files;
  }
  const sources = fillIqiyiCopyrightProofSources(availableFiles, fallbackCover);
  const prepared: string[] = [];
  for (const [index, source] of sources.entries()) {
    const output = path.join(taskDir, `iqiyi-copyright-proof-${index + 1}.jpg`);
    try {
      prepared.push(await writeJpegWithinLimit(
        source,
        output,
        undefined,
        undefined,
        iqiyiProofMaximumBytes - 100_000,
      ));
    } catch (error) {
      log(options, "[iqiyi-drama] copyright proof image unusable; replacing it with cover", {
        error: error instanceof Error ? error.message : String(error),
        file: source,
      });
      prepared.push(await writeJpegWithinLimit(
        fallbackCover,
        output,
        undefined,
        undefined,
        iqiyiProofMaximumBytes - 100_000,
      ));
    }
  }
  log(options, "[iqiyi-drama] copyright proof files prepared", {
    availableOwnershipImages: availableFiles.length,
    fallbackToCover: availableFiles.length === 0,
    files: prepared.map((file) => path.basename(file)),
  });
  return prepared;
}

export function fillIqiyiCopyrightProofSources(
  availableFiles: string[],
  fallbackCover: string,
  count = 4,
) {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error("IQIYI_COPYRIGHT_PROOF_COUNT_INVALID");
  }
  const sources = availableFiles.length > 0 ? availableFiles : [fallbackCover];
  return Array.from({ length: count }, (_unused, index) => sources[index % sources.length]!);
}

async function generateLandscapeCover(
  verticalCover: string,
  task: ClaimedIqiyiDramaTask,
  options: IqiyiDramaRuntimeOptions,
) {
  if (!options.aiClient) throw new Error("DRAMA_AI_API_KEY_REQUIRED");
  const model = options.aiImageModel?.trim();
  if (!model) throw new Error("DRAMA_AI_IMAGE_MODEL_REQUIRED");
  if (!options.assetDownloadDir) throw new Error("爱奇艺素材下载目录未配置");

  const prompt = buildIqiyiLandscapeCoverPrompt(task.playlet);
  const source = await readFile(verticalCover);
  const cacheKey = createHash("sha256")
    .update(source)
    .update(model)
    .update(iqiyiLandscapePromptVersion)
    .update(prompt)
    .digest("hex")
    .slice(0, 24);
  const outputDir = path.join(assetPaths(options.assetDownloadDir).generatedCovers, cacheKey);
  const output = coverPath(outputDir, { width: 1920, height: 1080 }, "iqiyi-landscape-1920x1080.jpg");
  await mkdir(outputDir, { recursive: true });
  if (await access(output).then(() => true, () => false)) {
    log(options, `[iqiyi-drama] reused AI landscape cover cache: ${output}`);
    return output;
  }

  let lastError: unknown;
  const generationAttempts = Math.max(
    1,
    Math.min(11, Math.floor(options.aiCoverGenerationRetryAttempts ?? 3) + 1),
  );
  for (let attempt = 1; attempt <= generationAttempts; attempt += 1) {
    const temporaryOutput = path.join(
      outputDir,
      `.iqiyi-landscape-${process.pid}-${Date.now()}-${attempt}.jpg`,
    );
    try {
      log(
        options,
        `[iqiyi-drama] generating landscape cover with AI model=${model} ` +
          `attempt=${attempt}/${generationAttempts}`,
      );
      const result = await options.aiClient.generateImage({
        model,
        prompt: attempt > 1 ? buildIqiyiCoverRetryPrompt(prompt) : prompt,
        referenceImages: [{ type: "file", path: verticalCover }],
        size: "2560x1440",
        watermark: false,
      });
      const generated = result.images[0];
      if (!generated) throw new Error("DRAMA_AI_IMAGE_RESPONSE_MISSING");
      await writeJpegWithinLimit(
        Buffer.from(generated.data),
        temporaryOutput,
        1920,
        1080,
        iqiyiCoverMaximumBytes,
      );
      const validation = await validateIqiyiLandscapeCover(
        temporaryOutput,
        task.playlet.title,
        options,
      );
      if (!validation.passed) {
        throw new Error(
          `IQIYI_DRAMA_AI_COVER_TEXT_VALIDATION_FAILED: ${validation.failures.join("；")}`,
        );
      }
      if (validation.warnings.length > 0) {
        log(options, "[iqiyi-drama] AI landscape cover text validation warnings", {
          warnings: validation.warnings,
        });
      }
      await rename(temporaryOutput, output);
      log(options, `[iqiyi-drama] AI landscape cover passed text validation: ${output}`);
      return output;
    } catch (error) {
      lastError = error;
      log(
        options,
        `[iqiyi-drama] AI landscape cover attempt failed: ` +
          `${attempt}/${generationAttempts} ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      await rm(temporaryOutput, { force: true }).catch(() => undefined);
    }
  }
  throw Object.assign(new Error("IQIYI_DRAMA_AI_COVER_GENERATION_FAILED"), {
    cause: lastError,
  });
}

export async function prepareIqiyiMaterials(
  task: ClaimedIqiyiDramaTask,
  options: IqiyiDramaRuntimeOptions,
): Promise<PreparedIqiyiMaterials> {
  const root = materialRoot(options);
  const resourceName = task.originalTitle.trim();
  if (!resourceName) throw new Error("IQIYI_DRAMA_ORIGINAL_TITLE_REQUIRED");
  if (!options.assetDownloadDir) throw new Error("爱奇艺素材下载目录未配置");

  const taskDir = path.join(assetPaths(options.assetDownloadDir).tasks, String(task.accountTaskId));
  await mkdir(taskDir, { recursive: true });
  await validateLocalEpisodeVideos({
    localEpisodeVideoRoot: root,
    resourceName,
    episodeCount: task.playlet.episodeCount,
  });
  log(options, `[iqiyi-drama] validated ${task.playlet.episodeCount} local episode videos`);
  const posters = await listLocalPosterImages({
    root,
    resourceName,
    includeAllMatches: true,
  });
  const localVertical = posters.find((poster) =>
    poster.width !== undefined && poster.height !== undefined && poster.height > poster.width
  ) ?? posters[0];
  const verticalSource = task.playlet.verticalCoverFile
    ? await resolveIqiyiAsset(task.playlet.verticalCoverFile, options, "vertical-cover")
    : localVertical?.file;
  if (!verticalSource) {
    throw new Error(
      `[poster-material-invalid] 未找到爱奇艺竖版封面；扫描目录=${path.join(root, resourceName)}`,
    );
  }
  await assertReadable(verticalSource, "竖版封面");
  const verticalCover = await writeJpegWithinLimit(
    verticalSource,
    path.join(taskDir, "cover-portrait.jpg"),
    1080,
    1440,
    iqiyiCoverMaximumBytes,
  );

  const horizontalSource = task.playlet.horizontalCoverFile
    ? await resolveIqiyiAsset(task.playlet.horizontalCoverFile, options, "horizontal-cover")
    : await generateLandscapeCover(verticalCover, task, options);
  await assertReadable(horizontalSource, "横版封面");
  const horizontalCover = task.playlet.horizontalCoverFile
    ? await writeJpegWithinLimit(
      horizontalSource,
      path.join(taskDir, "cover-landscape.jpg"),
      1920,
      1080,
      iqiyiCoverMaximumBytes,
    )
    : horizontalSource;

  const [productionProofFiles, copyrightProofFiles] = await Promise.all([
    prepareProofReferences(
      task.playlet.copyright.productionProofFiles,
      taskDir,
      verticalCover,
      options,
    ),
    prepareCopyrightProofFiles(root, resourceName, taskDir, verticalCover, options),
  ]);

  task.playlet.verticalCoverFile = verticalCover;
  task.playlet.horizontalCoverFile = horizontalCover;
  task.playlet.copyright.productionProofFiles = productionProofFiles;
  return { verticalCover, horizontalCover, productionProofFiles, copyrightProofFiles };
}
