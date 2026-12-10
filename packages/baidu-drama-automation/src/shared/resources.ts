import { analyzeImagesAsJson, type DramaAiClient } from "@dramabridge/ai";
import { createHash } from "node:crypto";
import path from "node:path";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import {
  isMissingLocalEpisodeDirectoryError,
  isNonRetryableBaiduNetdiskResourceError,
  releaseLocalMaterial,
  listLocalPosterImages,
  prepareCroppedImageVariant,
  readImageDimensions,
  validateLocalEpisodeVideos,
} from "@dramabridge/media-assets";
import { z } from "zod";
import { log } from "./logger.js";
import { evaluateBaiduCoverReview } from "./cover-review.js";
import type { BaiduDramaRuntimeOptions, ClaimedBaiduDramaTask } from "./types.js";

export const BAIDU_DRAMA_LANDSCAPE_COVER_SIZE = {
  width: 1_280,
  height: 720,
} as const;

export const BAIDU_DRAMA_PORTRAIT_COVER_SIZE = {
  width: 1_200,
  height: 1_600,
} as const;

type BaiduCoverKind = "landscape" | "portrait";

const baiduAiCoverPromptVersion = "baidu-counterpart-cover-v5-clear-title-relaxed-review";
const baiduAiTransientRetryAttempts = 5;
const baiduAiTransientRetryBaseDelayMs = 1_000;
const activeAiCoverGenerations = new Map<string, Promise<string>>();

const baiduAiCoverValidationSchema = z.object({
  titlePresent: z.boolean(),
  titleReadable: z.boolean(),
  titleSeverelyIncorrect: z.boolean(),
  titleEvidence: z.enum(["clear", "uncertain"]).default("uncertain"),
  hasProhibitedOverlay: z.boolean(),
  hasClearlyUnrelatedOrGibberishText: z.boolean(),
  detectedTexts: z.array(z.string().trim().max(100)).max(30).default([]),
  blockingIssues: z.array(z.string().trim().max(300)).max(20).default([]),
  warnings: z.array(z.string().trim().max(300)).max(20).default([]),
});

const baiduCoverDetails = {
  landscape: {
    label: "16:9 横版",
    promptLabel: "宽幅横向",
    outputName: "baidu-cover-landscape-1280x720.jpg",
    size: "2560x1440",
    target: BAIDU_DRAMA_LANDSCAPE_COVER_SIZE,
  },
  portrait: {
    label: "3:4 竖版",
    promptLabel: "纵向",
    outputName: "baidu-cover-portrait-1200x1600.jpg",
    size: "1536x2048",
    target: BAIDU_DRAMA_PORTRAIT_COVER_SIZE,
  },
} as const;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function errorChain(error: unknown) {
  const chain: unknown[] = [];
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !visited.has(current)) {
    chain.push(current);
    visited.add(current);
    current = typeof current === "object" && "cause" in current
      ? (current as { cause?: unknown }).cause
      : undefined;
  }
  return chain;
}

function isBaiduAiTransientError(error: unknown) {
  return errorChain(error).some((item) => {
    const candidate = item as {
      code?: unknown;
      message?: unknown;
      name?: unknown;
      status?: unknown;
    };
    const status = typeof candidate?.status === "number" ? candidate.status : undefined;
    if (status === 408 || status === 429 || status === 504) return true;
    const text = [candidate?.name, candidate?.code, candidate?.message]
      .filter((value): value is string => typeof value === "string")
      .join(" ");
    return /(?:HTTP\s*)?(?:408|429|504)\b|too many requests|rate.?limit|timeout|timed out|abort(?:ed|error)|ETIMEDOUT|UND_ERR_(?:CONNECT_)?TIMEOUT/i.test(text);
  });
}

async function runBaiduAiWithTransientRetries<T>(options: {
  action: string;
  operation: () => Promise<T>;
  onLog?: (message: string) => void;
}) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= baiduAiTransientRetryAttempts; attempt += 1) {
    try {
      return await options.operation();
    } catch (error) {
      lastError = error;
      if (!isBaiduAiTransientError(error) || attempt >= baiduAiTransientRetryAttempts) throw error;
      const delayMs = Math.min(
        baiduAiTransientRetryBaseDelayMs * (2 ** (attempt - 1)),
        8_000,
      );
      options.onLog?.(
        `[baidu-cover-ai] AI ${options.action}遇到超时或限流，` +
          `${attempt}/${baiduAiTransientRetryAttempts}，${delayMs / 1_000} 秒后重试：${errorMessage(error)}`,
      );
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

export function baiduDramaResourceName(task: ClaimedBaiduDramaTask) {
  return task.originalTitle.trim();
}

export function baiduDramaLocalRoot(options: BaiduDramaRuntimeOptions) {
  const root = options.localEpisodeVideoRoot?.trim();
  if (!root) throw new Error("BAIDU_DRAMA_LOCAL_VIDEO_ROOT_REQUIRED");
  return root;
}

export async function ensureNetdiskResource(
  task: ClaimedBaiduDramaTask,
  options: BaiduDramaRuntimeOptions,
) {
  const shareText = task.playlet.baiduPanResourceLink?.trim();
  if (!shareText) return;
  if (!options.ensureBaiduNetdiskResource) {
    throw new Error("任务包含百度网盘链接，但百度短剧运行时未接入网盘下载能力");
  }
  const maxAttempts = Math.max(0, options.baiduNetdiskDownloadRetryAttempts ?? 3) + 1;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await options.ensureBaiduNetdiskResource({
        shareText,
        resourceName: baiduDramaResourceName(task),
        localEpisodeVideoRoot: baiduDramaLocalRoot(options),
        episodeCount: task.playlet.episodeCount,
        requiredPosterImages: 1,
        posterFallback: {
          title: task.playlet.title,
          summary: task.playlet.summary,
        },
      });
    } catch (error) {
      lastError = error;
      if (isNonRetryableBaiduNetdiskResourceError(error) || attempt === maxAttempts) break;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
  throw lastError;
}

export async function withBaiduEpisodeDirectoryRecovery<T>(
  task: ClaimedBaiduDramaTask,
  options: BaiduDramaRuntimeOptions,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!isMissingLocalEpisodeDirectoryError(error)) throw error;
    if (!task.playlet.baiduPanResourceLink?.trim()) {
      throw new Error(`[baidu-episode-source-missing] 本地剧集目录不存在，任务缺少用于补下载的百度网盘链接：${task.originalTitle}`, { cause: error });
    }
  }
  log(options, "[baidu-drama] 本地剧集目录缺失，正在从任务网盘链接补下载", { accountTaskId: task.accountTaskId }, "resources");
  const resource = await ensureNetdiskResource(task, options);
  try {
    return await operation();
  } finally {
    releaseLocalMaterial(resource);
  }
}

function remoteMaterialExtension(url: URL, contentType: string | null) {
  const urlExtension = path.extname(url.pathname);
  if (urlExtension && urlExtension.length <= 10) return urlExtension;
  const type = contentType?.split(";")[0].trim().toLowerCase();
  return ({
    "application/pdf": ".pdf",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
  } as Record<string, string>)[type ?? ""] ?? ".bin";
}

async function prepareMaterialReferences(
  references: string[],
  category: string,
  options: BaiduDramaRuntimeOptions,
) {
  const outputDir = path.join(
    options.assetDownloadDir ?? path.resolve(process.cwd(), ".drama-runs/baidu-drama/assets"),
    "material-upload",
    category,
  );
  await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });

  return Promise.all(references.map(async (reference, index) => {
    if (!/^https?:\/\//i.test(reference)) {
      const fileStat = await stat(reference).catch(() => undefined);
      if (!fileStat?.isFile() || fileStat.size <= 0) {
        throw new Error(`BAIDU_DRAMA_MATERIAL_FILE_NOT_FOUND: ${reference}`);
      }
      return reference;
    }

    const url = new URL(reference);
    const response = await fetch(reference, {
      redirect: "follow",
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new Error(`BAIDU_DRAMA_MATERIAL_DOWNLOAD_FAILED: HTTP ${response.status}: ${reference}`);
    }
    const extension = remoteMaterialExtension(url, response.headers.get("content-type"));
    const target = path.join(outputDir, `${category}-${index + 1}${extension}`);
    await writeFile(target, Buffer.from(await response.arrayBuffer()));
    log(options, `[baidu-drama] 公共材料下载完成：字段=${category} 文件=${target}`, undefined, "resources");
    return target;
  }));
}

async function isPreparedCover(file: string, kind: BaiduCoverKind) {
  const fileStat = await stat(file).catch(() => undefined);
  if (!fileStat?.isFile() || fileStat.size <= 0) return false;
  const dimensions = await readImageDimensions(file).catch(() => undefined);
  const target = baiduCoverDetails[kind].target;
  return dimensions?.width === target.width && dimensions.height === target.height;
}

function baiduCounterpartCoverPrompt(options: {
  kind: BaiduCoverKind;
  sourceKind: BaiduCoverKind | "generic";
  title: string;
}) {
  const target = baiduCoverDetails[options.kind];
  const sourceDescription = options.sourceKind === "landscape"
    ? "横向"
    : options.sourceKind === "portrait"
      ? "纵向"
      : "通用";
  return [
    `生成一张带完整中文剧名的${target.promptLabel}短剧成品海报。`,
    `画面主标题文字：${JSON.stringify(options.title)}。引号不绘入图片。按此文字顺序写全剧名，只排一次，长标题可以换行。`,
    `参考这张${sourceDescription}封面中的主要人物、服饰、时代和绘画风格，保留作品辨识度。`,
    options.kind === "landscape"
      ? "横向构图：人物安排在中上部，背景自然向左右延伸，画面下方排完整大标题。"
      : "纵向构图：主要人物安排在中上部，下方安排完整大标题，人物和标题形成清晰层次。",
    "主标题用清楚易读、与画面协调的中文海报字，和背景有明显反差，四周留边，不遮挡人脸。直接把标题绘入成图，不要只留空白标题区。",
    "人物鲜明，背景简洁，光影自然，画面精细。不要简单拉伸、镜像或重复拼接参考图。",
    "只绘制指定剧名，不沿用参考图的其他文字，不添加宣传文案、水印、二维码、尺寸标注或操作界面。",
  ].join("\n");
}

async function validateBaiduGeneratedCover(options: {
  generatedFile: string;
  title: string;
  aiClient: DramaAiClient;
}) {
  const completion = await analyzeImagesAsJson(options.aiClient, {
    images: [{ type: "file", path: options.generatedFile, detail: "high" }],
    prompt: [
      "按宽松的商业海报标准检查这张封面，只拦截明确影响使用的问题。",
      `目标剧名：${JSON.stringify(options.title)}。允许艺术字、分行、竖排、局部重复、标点变化及轻微笔画瑕疵；整体能辨认出目标剧名即可。`,
      "titleEvidence：只有确实看见海报没有主标题、主标题完全无法辨认或明显是错误剧名时填 clear；仅因 OCR 漏识、艺术字、遮挡或无法确信时填 uncertain，不得据此断言缺少剧名。",
      "辅助文案、地点、年代、人物介绍、宣传语、装饰小字及疑似乱码只记 warnings，不阻断。",
      "只有明确的其他作品名、广告引流、联系方式、二维码、水印或技术操作界面才属于额外文字的阻断问题。blockingIssues 必须描述实际位置及内容；无法确认时只记 warnings。",
      "detectedTexts 只记录图片上实际读到的文字，不能照抄目标剧名充当识别结果。",
      "只返回 JSON 对象，不要 Markdown 或解释。格式：" + JSON.stringify({
        titlePresent: true,
        titleReadable: true,
        titleSeverelyIncorrect: false,
        titleEvidence: "uncertain",
        hasProhibitedOverlay: false,
        hasClearlyUnrelatedOrGibberishText: false,
        detectedTexts: [options.title],
        blockingIssues: [],
        warnings: [],
      }),
    ].join("\n"),
    systemPrompt: "你只输出符合用户指定结构的 JSON 对象",
    maxTokens: 700,
    temperature: 0,
  });
  const validation = baiduAiCoverValidationSchema.parse(completion.data);
  return evaluateBaiduCoverReview(options.title, validation);
}

async function generateMissingBaiduCover(options: {
  referenceFile: string;
  sourceKind: BaiduCoverKind | "generic";
  kind: BaiduCoverKind;
  title: string;
  cacheDir: string;
  aiImageModel: string;
  aiCoverGenerationRetryAttempts?: number;
  getAiClient: () => DramaAiClient;
  onLog?: (message: string) => void;
}) {
  const reference = await readFile(options.referenceFile);
  const cacheKey = createHash("sha256")
    .update(reference)
    .update(options.aiImageModel)
    .update(options.title)
    .update(options.kind)
    .update(baiduAiCoverPromptVersion)
    .digest("hex")
    .slice(0, 24);
  const cacheDirectory = path.join(options.cacheDir, cacheKey);
  const output = path.join(cacheDirectory, baiduCoverDetails[options.kind].outputName);
  if (await isPreparedCover(output, options.kind)) {
    options.onLog?.(`[baidu-cover-ai] 复用 AI ${baiduCoverDetails[options.kind].label}封面：${output}`);
    return output;
  }

  const active = activeAiCoverGenerations.get(cacheKey);
  if (active) return active;
  const operation = (async () => {
    if (await isPreparedCover(output, options.kind)) return output;
    await mkdir(cacheDirectory, { recursive: true });
    options.onLog?.(
      `[baidu-cover-ai] 正在根据${options.sourceKind === "portrait" ? "竖版" : options.sourceKind === "landscape" ? "横版" : "通用"}封面` +
        `生成${baiduCoverDetails[options.kind].label}封面，模型=${options.aiImageModel}`,
    );
    const aiClient = options.getAiClient();
    const basePrompt = baiduCounterpartCoverPrompt(options);
    const generationAttempts = Math.max(
      1,
      Math.min(11, Math.floor(options.aiCoverGenerationRetryAttempts ?? 3) + 1),
    );
    let lastError: unknown;
    let previousValidationFailure: string | undefined;
    for (let attempt = 1; attempt <= generationAttempts; attempt += 1) {
      const nonce = `${process.pid}-${Date.now()}-${attempt}`;
      const temporarySource = path.join(
        cacheDirectory,
        `.generated-${options.kind}-${nonce}.image`,
      );
      const temporaryOutput = path.join(
        cacheDirectory,
        `.prepared-${options.kind}-${nonce}.jpg`,
      );
      try {
        const retryInstruction = previousValidationFailure
          ? `\n重新制作：将指定剧名 ${JSON.stringify(options.title)} 放大并完整排入下方，与背景拉开反差；保持人物和背景简洁，只保留指定剧名。`
          : "";
        const result = await runBaiduAiWithTransientRetries({
          action: "封面生成",
          onLog: options.onLog,
          operation: () => aiClient.generateImage({
            model: options.aiImageModel,
            prompt: basePrompt + retryInstruction,
            referenceImages: [{ type: "file", path: options.referenceFile }],
            size: baiduCoverDetails[options.kind].size,
            watermark: false,
          }),
        });
        const generated = result.images[0];
        if (!generated?.data.length) {
          throw new Error("BAIDU_DRAMA_AI_COVER_RESPONSE_MISSING");
        }
        await writeFile(temporarySource, Buffer.from(generated.data));
        await prepareCroppedImageVariant({
          inputFile: temporarySource,
          outputFile: temporaryOutput,
          ...baiduCoverDetails[options.kind].target,
          jpegQuality: 92,
          maxFileBytes: 4_700_000,
          onLog: options.onLog,
        });
        const validation = await runBaiduAiWithTransientRetries({
          action: "封面文字验收",
          onLog: options.onLog,
          operation: () => validateBaiduGeneratedCover({
            generatedFile: temporaryOutput,
            title: options.title,
            aiClient,
          }),
        }).catch(error => {
          options.onLog?.(`[baidu-cover-ai] 验图服务未能给出有效结论，保留已生成且尺寸合格的封面继续：${errorMessage(error)}`);
          return { passed: true, failures: [], warnings: ["验图未完成，未将识别异常当作封面不合格"] };
        });
        if (!validation.passed) {
          previousValidationFailure = validation.failures.join("；");
          const rejected = path.join(cacheDirectory, "last-rejected.jpg");
          await rm(rejected, { force: true });
          await rename(temporaryOutput, rejected);
          throw new Error(
            `BAIDU_DRAMA_AI_COVER_TEXT_VALIDATION_FAILED: ${previousValidationFailure}；原图：${rejected}`,
          );
        }
        if (validation.warnings.length > 0) {
          options.onLog?.(
            `[baidu-cover-ai] 封面文字验收警告（不阻断）：${validation.warnings.join("；")}`,
          );
        }
        await rm(output, { force: true });
        await rename(temporaryOutput, output);
        options.onLog?.(
          `[baidu-cover-ai] AI ${baiduCoverDetails[options.kind].label}封面已准备完成${validation.warnings.length ? "（含非阻断警告）" : "，文字验收通过"}：${output}`,
        );
        return output;
      } catch (error) {
        lastError = error;
        options.onLog?.(
          `[baidu-cover-ai] AI 封面生成或文字验收失败：${attempt}/${generationAttempts} ` +
            errorMessage(error),
        );
        if (isBaiduAiTransientError(error)) break;
      } finally {
        await Promise.all([
          rm(temporarySource, { force: true }).catch(() => undefined),
          rm(temporaryOutput, { force: true }).catch(() => undefined),
        ]);
      }
    }
    throw Object.assign(
      new Error(`BAIDU_DRAMA_AI_COVER_GENERATION_FAILED: ${errorMessage(lastError)}`),
      { cause: lastError },
    );
  })().finally(() => {
    activeAiCoverGenerations.delete(cacheKey);
  });
  activeAiCoverGenerations.set(cacheKey, operation);
  return operation;
}

export async function prepareBaiduDramaCoverVariants(options: {
  sourceFile: string;
  landscapeSourceFile?: string;
  portraitSourceFile?: string;
  title: string;
  outputDir: string;
  aiCacheDir?: string;
  aiImageModel?: string;
  aiCoverGenerationRetryAttempts?: number;
  createAiClient?: () => DramaAiClient;
  onLog?: (message: string) => void;
}) {
  await rm(options.outputDir, { recursive: true, force: true });
  const aiCacheDir = options.aiCacheDir ?? path.join(path.dirname(options.outputDir), "ai-cover-cache");
  let landscapeSourceFile = options.landscapeSourceFile;
  let portraitSourceFile = options.portraitSourceFile;
  const needsAi = !landscapeSourceFile || !portraitSourceFile;
  let aiClient: DramaAiClient | undefined;
  const getAiClient = () => {
    if (aiClient) return aiClient;
    if (!options.createAiClient) throw new Error("DRAMA_AI_API_KEY_REQUIRED");
    aiClient = options.createAiClient();
    return aiClient;
  };
  const aiImageModel = needsAi ? options.aiImageModel?.trim() : undefined;
  if (needsAi && !aiImageModel) throw new Error("DRAMA_AI_IMAGE_MODEL_REQUIRED");

  if (!landscapeSourceFile && portraitSourceFile) {
    landscapeSourceFile = await generateMissingBaiduCover({
      referenceFile: portraitSourceFile,
      sourceKind: "portrait",
      kind: "landscape",
      title: options.title,
      cacheDir: aiCacheDir,
      aiImageModel: aiImageModel!,
      aiCoverGenerationRetryAttempts: options.aiCoverGenerationRetryAttempts,
      getAiClient,
      onLog: options.onLog,
    });
  } else if (!portraitSourceFile && landscapeSourceFile) {
    portraitSourceFile = await generateMissingBaiduCover({
      referenceFile: landscapeSourceFile,
      sourceKind: "landscape",
      kind: "portrait",
      title: options.title,
      cacheDir: aiCacheDir,
      aiImageModel: aiImageModel!,
      aiCoverGenerationRetryAttempts: options.aiCoverGenerationRetryAttempts,
      getAiClient,
      onLog: options.onLog,
    });
  } else if (!landscapeSourceFile && !portraitSourceFile) {
    [landscapeSourceFile, portraitSourceFile] = await Promise.all([
      generateMissingBaiduCover({
        referenceFile: options.sourceFile,
        sourceKind: "generic",
        kind: "landscape",
        title: options.title,
        cacheDir: aiCacheDir,
        aiImageModel: aiImageModel!,
        aiCoverGenerationRetryAttempts: options.aiCoverGenerationRetryAttempts,
        getAiClient,
        onLog: options.onLog,
      }),
      generateMissingBaiduCover({
        referenceFile: options.sourceFile,
        sourceKind: "generic",
        kind: "portrait",
        title: options.title,
        cacheDir: aiCacheDir,
        aiImageModel: aiImageModel!,
        aiCoverGenerationRetryAttempts: options.aiCoverGenerationRetryAttempts,
        getAiClient,
        onLog: options.onLog,
      }),
    ]);
  }

  const [landscape, portrait] = await Promise.all([
    prepareCroppedImageVariant({
      inputFile: landscapeSourceFile!,
      outputFile: path.join(options.outputDir, "baidu-cover-landscape-1280x720.jpg"),
      ...BAIDU_DRAMA_LANDSCAPE_COVER_SIZE,
      jpegQuality: 92,
      maxFileBytes: 4_700_000,
      onLog: options.onLog,
    }),
    prepareCroppedImageVariant({
      inputFile: portraitSourceFile!,
      outputFile: path.join(options.outputDir, "baidu-cover-portrait-1200x1600.jpg"),
      ...BAIDU_DRAMA_PORTRAIT_COVER_SIZE,
      jpegQuality: 92,
      maxFileBytes: 4_700_000,
      onLog: options.onLog,
    }),
  ]);
  return { landscape, portrait };
}

export async function prepareBaiduDramaResources(
  task: ClaimedBaiduDramaTask,
  options: BaiduDramaRuntimeOptions,
) {
  const resourceName = baiduDramaResourceName(task);
  const localEpisodeVideoRoot = baiduDramaLocalRoot(options);
  const [
    productionProofFiles,
    licenseProofFiles,
    qualificationProofFiles,
    costProofFiles,
    commitmentFiles,
  ] =
    await Promise.all([
      prepareMaterialReferences(
        task.playlet.copyright.productionProofFiles,
        "copyright-production",
        options,
      ),
      prepareMaterialReferences(
        task.playlet.copyright.licenseProofFiles,
        "copyright-license",
        options,
      ),
      prepareMaterialReferences(
        task.playlet.qualification.proofFiles,
        "qualification",
        options,
      ),
      prepareMaterialReferences(
        task.playlet.productionCost.proofFiles,
        "production-cost",
        options,
      ),
      prepareMaterialReferences(
        task.playlet.commitmentFiles,
        "commitment",
        options,
      ),
    ]);
  task.playlet.copyright.productionProofFiles = productionProofFiles;
  task.playlet.copyright.licenseProofFiles = licenseProofFiles;
  task.playlet.qualification.proofFiles = qualificationProofFiles;
  task.playlet.productionCost.proofFiles = costProofFiles;
  task.playlet.commitmentFiles = commitmentFiles;
  await withBaiduEpisodeDirectoryRecovery(task, options, () => validateLocalEpisodeVideos({
    localEpisodeVideoRoot,
    resourceName,
    episodeCount: task.playlet.episodeCount,
  }));
  const posters = await listLocalPosterImages({
    root: localEpisodeVideoRoot,
    resourceName,
    includeAllMatches: true,
  });
  if (posters.length === 0) {
    throw new Error("[poster-material-invalid] 未找到文件名或目录名包含“封面”或“海报”的图片");
  }
  const coverSource = posters[0];
  const landscapeSource = posters
    .filter((poster) => poster.width !== undefined && poster.height !== undefined && poster.width > poster.height)
    .sort((left, right) => (
      Math.abs((left.width! / left.height!) - (16 / 9))
      - Math.abs((right.width! / right.height!) - (16 / 9))
    ))[0];
  const portraitSource = posters
    .filter((poster) => (
    poster.width !== undefined && poster.height !== undefined && poster.height > poster.width
    ))
    .sort((left, right) => (
      Math.abs((left.width! / left.height!) - (3 / 4))
      - Math.abs((right.width! / right.height!) - (3 / 4))
    ))[0];
  const outputDir = path.join(
    options.assetDownloadDir ?? path.resolve(process.cwd(), ".drama-runs/baidu-drama/assets"),
    "poster-upload",
  );
  const onResizeLog = (message: string) =>
    log(options, `[baidu-drama] ${message}`, undefined, "resources");
  const { landscape, portrait } = await prepareBaiduDramaCoverVariants({
    sourceFile: coverSource.file,
    landscapeSourceFile: landscapeSource?.file,
    portraitSourceFile: portraitSource?.file,
    title: task.playlet.title,
    outputDir,
    aiCacheDir: path.join(
      options.assetDownloadDir ?? path.resolve(process.cwd(), ".drama-runs/baidu-drama/assets"),
      "ai-cover-cache",
    ),
    aiImageModel: options.aiImageModel,
    aiCoverGenerationRetryAttempts: options.aiCoverGenerationRetryAttempts,
    createAiClient: options.createAiClient,
    onLog: onResizeLog,
  });
  task.playlet.localCoverFile = landscape.file;
  task.playlet.localLandscapeCoverFile = landscape.file;
  task.playlet.localPortraitCoverFile = portrait.file;
  return {
    coverFile: landscape.file,
    landscapeCoverFile: landscape.file,
    portraitCoverFile: portrait.file,
    localEpisodeVideoRoot,
    resourceName,
  };
}
