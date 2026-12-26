import { assetPaths, coverPath } from "@dramabridge/file-utils";
import {
  buildHuolongCoverPrompt,
  buildHuolongCoverReviewPrompt,
  huolongCoverPromptVersion,
} from "@dramabridge/platform-prompts";
import { snapshotAiFailureMaterials, parseAiJsonObject, type DramaAiClient } from "@dramabridge/ai";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { extractRandomVideoFrames, prepareContainedImageVariant } from "@dramabridge/media-assets";
import { typesetHuolongTitle } from "./cover-title.js";
import { log } from "./logger.js";
import type { ClaimedTencentHuolongDramaTask, TencentHuolongRuntimeOptions } from "./types.js";

export type TencentHuolongCoverFiles = {
  landscape: string;
  portrait: string;
  ranking: string;
  card: string;
};

const targets = {
  landscape: {
    width: 1920,
    height: 1080,
    label: "横版封面",
    title: true,
  },
  portrait: {
    width: 770,
    height: 1080,
    generationSize: "1024x1440",
    label: "竖版封面",
    title: true,
  },
  ranking: {
    width: 2450,
    height: 800,
    label: "榜单封面",
    title: false,
  },
  card: {
    width: 1500,
    height: 1200,
    label: "横版卡片图",
    title: true,
  },
} as const;

const activeCovers = new Map<string, Promise<string>>();

function reviewReason(text: string, requiresTitle: boolean, title: string): string | undefined {
  // A bare PASS cannot establish which title was actually visible.
  if (!requiresTitle && /^PASS[.!。！]?$/iu.test(text.trim())) return;
  const data = parseAiJsonObject(text);
  const seen = typeof data.visibleText === "string" ? data.visibleText.trim() : undefined;
  const reason = typeof data.reason === "string" ? data.reason.trim() : "";
  const normalize = (value: string) => value.normalize("NFKC").replace(/[\s\p{P}]/gu, "");
  const matches = seen !== undefined && (requiresTitle ? normalize(seen) === normalize(title) : seen === "");
  if (data.verdict === "pass" && matches) return;
  if (data.verdict === "fail" && seen !== undefined && reason && (requiresTitle || seen)) {
    return [reason, seen && `画面文字：${seen}`].filter(Boolean).join("；").slice(0, 350);
  }
  throw new Error("验图回复缺少明确结论或与画面文字记录矛盾");
}

async function reviewCover(client: DramaAiClient, file: string, title: string, requiresTitle: boolean, label: string, options: TencentHuolongRuntimeOptions) {
  const { rule, prompt } = buildHuolongCoverReviewPrompt(title, requiresTitle, label);
  let detail = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    let reply = "";
    try {
      const result = await client.analyzeImages({
        images: [{ type: "file", path: file, mimeType: "image/jpeg", detail: "high" }],
        prompt,
        temperature: 0,
      });
      reply = result.text;
      if (result.finishReason === "length") throw new Error("验图回复被截断");
      const reason = reviewReason(reply, requiresTitle, title);
      return reason ? { reason, reply, model: result.model } : undefined;
    } catch (error) {
      detail = reply ? `验图回复：${reply.trim().slice(0, 350)}` : error instanceof Error ? error.message : String(error);
      log(options, `${label}原图复核 ${attempt}/2 未得到明确结论：${detail}`);
    }
  }
  const materialId = await snapshotAiFailureMaterials([{ type: "file", path: file }]);
  const evidence = JSON.stringify({ aiFailureMaterialId: materialId, 操作: "封面复核", 剧名: title, 提示词: rule });
  throw new Error(`${label}验图未能确认，已保留原图，下次重试将继续验图。文件：${file}；${detail}\n【AI 请求内容开始】\n${evidence}\n【AI 请求内容结束】`);
}

async function generateCover(
  kind: keyof typeof targets,
  reference: { files: readonly string[]; digest: string; summary: string },
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
) {
  if (!options.aiClient) throw new Error("DRAMA_AI_API_KEY_REQUIRED");
  if (!options.aiImageModel?.trim()) throw new Error("DRAMA_AI_IMAGE_MODEL_REQUIRED");
  if (!options.assetDownloadDir?.trim()) throw new Error("TENCENT_HUOLONG_DRAMA_ASSET_DIR_REQUIRED");
  const target = targets[kind];
  const generationSize = "generationSize" in target
    ? target.generationSize
    : `${target.width}x${target.height}`;
  // Use stable source evidence so a different phrasing on a task retry does
  // not discard a verified cover or an image waiting for another review.
  const cacheKey = createHash("sha256")
    .update(JSON.stringify([reference.digest, options.aiImageModel, kind, huolongCoverPromptVersion,
      generationSize, task.playlet.title, task.playlet.summary, target.title ? task.playlet.themeType : null]))
    .digest("hex").slice(0, 24);
  const outputDir = path.join(assetPaths(options.assetDownloadDir).generatedCovers, cacheKey);
  const output = coverPath(outputDir, target, `${kind}-${target.width}x${target.height}.jpg`);
  const existing = activeCovers.get(output);
  if (existing) return existing;
  const work = prepare().catch(error => {
    throw new Error(`TENCENT_HUOLONG_DRAMA_AI_COVER_GENERATION_FAILED: ${target.label}，${error instanceof Error ? error.message : String(error)}`, { cause: error });
  });
  activeCovers.set(output, work);
  try {
    return await work;
  } finally {
    activeCovers.delete(output);
  }

  async function prepare() {
    if (await access(output).then(() => true, () => false)) return output;
    await mkdir(outputDir, { recursive: true });
    const generationAttempts = Math.max(
      1,
      Math.min(11, Math.floor(options.aiCoverGenerationRetryAttempts ?? 3) + 1),
    );
    const pending = path.join(outputDir, "pending.jpg");
    const rejectionFile = path.join(outputDir, "last-rejected.txt");
    let generationPrompt: string | undefined;
    let correction = await readFile(rejectionFile, "utf8").catch(() => "");
    for (let attempt = 1; attempt <= generationAttempts; attempt++) {
      if (!await access(pending).then(() => true, () => false)) {
        log(options, `[tencent-huolong-drama] generating AI ${kind} cover: attempt=${attempt}/${generationAttempts}`);
        generationPrompt = buildHuolongCoverPrompt(kind, target, { title: task.playlet.title, summary: reference.summary }, correction);
        const generated = await options.aiClient!.generateImage({
          model: options.aiImageModel,
          referenceImages: reference.files.map(file => ({ type: "file", path: file })),
          size: generationSize,
          watermark: false,
          count: 1,
          prompt: generationPrompt,
        });
        const image = generated.images[0];
        if (!image?.data.length) throw new Error("TENCENT_HUOLONG_DRAMA_AI_COVER_EMPTY");
        const temporary = path.join(outputDir, `.generated-${randomUUID()}`);
        try {
          await writeFile(temporary, image.data);
          await prepareContainedImageVariant({
            inputFile: temporary, outputFile: temporary + ".jpg",
            width: target.width, height: target.height, maxFileBytes: 9_500_000, jpegQuality: 92,
            onLog: message => log(options, message),
          });
          if (target.title) await typesetHuolongTitle(temporary + ".jpg", task.playlet.title, options.loadCoverFont, task.playlet.themeType);
          await rename(temporary + ".jpg", pending);
        } finally {
          await rm(temporary, { force: true });
          await rm(temporary + ".jpg", { force: true });
        }
      }

      const review = await reviewCover(options.aiClient!, pending, task.playlet.title, target.title, target.label, options);
      if (!review) {
        await rename(pending, output);
        return output;
      }
      const rejection = review.reason;
      correction = rejection;
      const rejected = path.join(outputDir, "last-rejected.jpg");
      await rename(pending, rejected);
      await writeFile(rejectionFile, rejection, "utf8");
      log(options, `${target.label}未通过校验：${rejection}；原图：${rejected}`);
      if (attempt === generationAttempts) {
        const materialId = await snapshotAiFailureMaterials([
          ...reference.files.map(file => ({ type: "file" as const, path: file })), { type: "file", path: rejected },
        ]);
        const evidence = JSON.stringify({ aiFailureMaterialId: materialId, 操作: "封面校验", 剧名: task.playlet.title,
          生图模型: options.aiImageModel, 提示词: generationPrompt, 验图模型: review.model, 验图回复: review.reply, 原因: rejection });
        throw new Error(`${target.label}校验未通过：${rejection}；原图：${rejected}\n【AI 请求内容开始】\n${evidence}\n【AI 请求内容结束】`);
      }
    }
    throw new Error("封面生成次数配置无效");
  }
}

export async function prepareTencentHuolongCovers(
  files: readonly string[],
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
  summary: string,
): Promise<TencentHuolongCoverFiles> {
  if (!files.length) throw new Error("腾讯封面缺少正片参考画面");
  const hash = createHash("sha256");
  for (const file of files) hash.update(await readFile(file));
  const reference = { files, digest: hash.digest("hex"), summary };
  async function pair(first: keyof typeof targets, second: keyof typeof targets) {
    const [a, b] = await Promise.allSettled([
      generateCover(first, reference, task, options), generateCover(second, reference, task, options),
    ]);
    if (a.status === "rejected") throw a.reason;
    if (b.status === "rejected") throw b.reason;
    return [a.value, b.value] as const;
  }
  const [landscape, portrait] = await pair("landscape", "portrait");
  const [ranking, card] = await pair("ranking", "card");
  return { landscape, portrait, ranking, card };
}

export async function prepareTencentHuolongEpisodeCovers(
  firstEpisodeFile: string | undefined,
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
  summary: string,
) {
  if (!firstEpisodeFile) throw new Error("腾讯封面缺少第一集正片，请检查上传文件");
  if (!options.assetDownloadDir) throw new Error("TENCENT_HUOLONG_DRAMA_ASSET_DIR_REQUIRED");
  await mkdir(options.assetDownloadDir, { recursive: true });
  const outputDir = await mkdtemp(path.join(options.assetDownloadDir, "cover-frames-"));
  try {
    const frames = await extractRandomVideoFrames({
      inputFile: firstEpisodeFile, outputDir, count: 2,
      // Fixed points (30% and 70%) avoid credits and keep retries cacheable.
      random: () => 0.5, signal: AbortSignal.timeout(60_000),
      onLog: message => log(options, message),
    });
    return await prepareTencentHuolongCovers(frames.files, task, options, summary);
  } finally {
    await rm(outputDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
