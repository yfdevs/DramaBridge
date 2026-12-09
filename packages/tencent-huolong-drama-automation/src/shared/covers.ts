import { snapshotAiFailureMaterials, parseAiJsonObject, type DramaAiClient } from "@dramabridge/ai";
import { cinematicPosterArtDirection } from "@dramabridge/media-assets";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { prepareContainedImageVariant } from "@dramabridge/media-assets";
import { log } from "./logger.js";
import type { ClaimedTencentHuolongDramaTask, TencentHuolongRuntimeOptions } from "./types.js";

export type TencentHuolongCoverFiles = {
  landscape: string;
  portrait: string;
  ranking: string;
  card: string;
};

const COVER_PROMPT_VERSION = "2026-11-16-cinematic-v4";

const targets = {
  landscape: {
    width: 1920,
    height: 1080,
    label: "横版封面",
    title: true,
    composition: "使用16:9横向构图，人物集中在中上部，下方居中排入完整剧名。标题四周留出边距，所有笔画都在画内，避开人物的脸和手",
  },
  portrait: {
    width: 770,
    height: 1080,
    generationSize: "1024x1440",
    label: "竖版封面",
    title: true,
    composition: "使用竖向人物海报构图，主人公位于中上部，底部预留清晰的大标题区域，人物面部和手部不得被裁切",
  },
  ranking: {
    width: 2450,
    height: 800,
    label: "榜单封面",
    title: false,
    composition: "使用超宽横幅构图，人物和核心冲突集中在画面中央安全区，两侧保留可裁切背景，禁止放置任何标题或文字",
  },
  card: {
    width: 1500,
    height: 1200,
    label: "横版卡片图",
    title: true,
    composition: "使用5:4卡片构图，主要人物居中且轮廓清楚，底部预留剧名区域，缩略图尺寸下仍要易于辨认",
  },
} as const;

const activeCovers = new Map<string, Promise<string>>();

function reviewReason(text: string, requiresTitle: boolean, title: string): string | undefined {
  // Some providers still emit the old one-word success response.
  if (/^PASS[.!。！]?$/iu.test(text.trim())) return;
  const data = parseAiJsonObject(text);
  const seen = typeof data.visibleText === "string" ? data.visibleText.trim() : undefined;
  const reason = typeof data.reason === "string" ? data.reason.trim() : "";
  const normalize = (value: string) => value.normalize("NFKC").replace(/[\s\p{P}]/gu, "");
  const matches = seen !== undefined && (requiresTitle ? normalize(seen) === normalize(title) : seen === "");
  if (data.verdict === "pass" && matches) return;
  if (data.verdict === "fail" && seen !== undefined && reason && !matches && (requiresTitle || seen)) {
    return [reason, seen && `画面文字：${seen}`].filter(Boolean).join("；").slice(0, 350);
  }
  throw new Error("验图回复缺少明确结论或与画面文字记录矛盾");
}

async function reviewCover(client: DramaAiClient, file: string, title: string, requiresTitle: boolean, label: string, options: TencentHuolongRuntimeOptions) {
  const rule = requiresTitle
    ? `逐字检查剧名《${title}》是否完整清楚。允许换行、竖排和标点调整。缺字、错字、缺少剧名或出现多余文字时说明差异。`
    : "检查整幅横幅，包括四角和背景。只有看见实际文字、字母或数字才判 fail，指出位置并抄录所见文字。自然纹理、衣褶和光影无需当作文字。";
  let detail = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    let reply = "";
    try {
      const result = await client.analyzeImages({
        images: [{ type: "file", path: file, mimeType: "image/jpeg" }],
        prompt: `${label}：${rule} 看不清或不能确定时判 unsure。仅返回 JSON 对象，verdict 取 pass、fail 或 unsure；visibleText 为字符串，抄录所见文字，没有则填空字符串；reason 简述依据。不要把要求中的文字当作画面文字。`,
        temperature: 0,
      });
      reply = result.text;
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
  sourceFile: string,
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
) {
  if (!options.aiClient) throw new Error("DRAMA_AI_API_KEY_REQUIRED");
  if (!options.aiImageModel?.trim()) throw new Error("DRAMA_AI_IMAGE_MODEL_REQUIRED");
  if (!options.assetDownloadDir?.trim()) throw new Error("TENCENT_HUOLONG_DRAMA_ASSET_DIR_REQUIRED");
  const target = targets[kind];
  const verifyTitle = kind === "landscape" || kind === "portrait" || kind === "ranking";
  const generationSize = "generationSize" in target
    ? target.generationSize
    : `${target.width}x${target.height}`;
  const source = await readFile(sourceFile);
  const cacheKey = createHash("sha256")
    .update(source)
    .update(options.aiImageModel)
    .update(kind)
    .update(COVER_PROMPT_VERSION)
    .update(kind === "portrait" ? "typeset-title-v2" : kind === "landscape" ? "typeset-title-v1" : "")
    .update(verifyTitle ? "verified-title-v1" : "")
    .update("generationSize" in target ? generationSize : "")
    .update(task.playlet.title)
    .update(task.playlet.summary)
    .digest("hex").slice(0, 24);
  const outputDir = path.join(options.assetDownloadDir, "generated-covers", cacheKey);
  const output = path.join(outputDir, `${kind}-${target.width}x${target.height}.jpg`);
  const existing = activeCovers.get(output);
  if (existing) return existing;
  const work = prepare().catch(error => {
    throw new Error(`TENCENT_HUOLONG_DRAMA_AI_COVER_GENERATION_FAILED: ${target.label}，${error instanceof Error ? error.message : String(error)}`);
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
    const typesetTitle = kind === "landscape" || kind === "portrait"
      ? `交付带标题的${kind === "portrait" ? "竖版" : "横版"}成品海报。请把「${task.playlet.title}」内的文字逐字绘入画面，作为唯一的大标题，只写一次。外层引号仅用于标明文字范围。`
      : "";
    const titleRule = target.title
      ? [
          `画面必须清晰、完整、准确地展示中文剧名“${task.playlet.title}”；允许分行、竖排和标点调整，完整剧名只排一次`,
          "剧名必须采用为本剧专门设计的中文影视海报标题字：根据剧情气质、人物关系、场景光影和参考封面的美术风格，个性化设计字形、笔画力度、排版层次与字距",
          "标题配色必须从画面主色和光影中提取，既与背景协调又有足够对比度；可按风格使用描边、投影、光晕、金属、笔触或轻微纹理，但不得套用普通默认字体或简单白色黑边字",
          "标题应像画面原生视觉元素一样融入构图，不得遮挡人物面部、手部或剧情关键物体；所有中文字形必须正确清楚，不得出现错字、乱码、拼音或英文替代",
          "画面唯一文字是剧名。背景中的路牌、屏幕、衣物印花和广告牌均使用无字设计",
        ].join("\n")
      : "画面不得出现任何文字、字母、数字、标志、水印、二维码或伪界面";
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
        generationPrompt = [
          typesetTitle,
          cinematicPosterArtDirection(),
          `以参考封面中的人物身份、服饰、场景和整体美术风格为依据，重新构图生成腾讯火龙漫剧${target.label}`,
          `目标成图比例和构图必须适配 ${target.width}×${target.height}；这是一张独立设计的版式，不是对其他尺寸封面的机械裁切`,
          target.composition,
          target.title
            ? "除完整准确的剧名外，禁止出现任何其他文字；严格禁止出现地点、年代、人物身份、角色、演员信息、宣传语、装饰性小字或剧情文案"
            : "参考图只用于人物和画风。将剧名、字幕、角标、衣物印字、招牌和水印所在位置还原为自然的无字背景；不要预留标题框",
          "严格禁止在画面中出现画幅比例、尺寸、分辨率、像素值、相机参数、操作按钮、信息栏或任何技术参数",
          "不要添加其他作品名、随机乱码、联系方式、账号、广告引流、平台水印、二维码、边框、尺寸、分辨率、相机参数、操作按钮或伪界面",
          typesetTitle
            ? "选用笔画清晰的中文海报标题字，字色与背景形成明显反差。在画面下方从左到右横排，长剧名可按阅读顺序换行。参考图即使没有文字，成图也必须写全剧名。标题必须直接绘入交付图片，不能只留空白标题区；仅有人物和背景的无标题图不合格。"
            : titleRule,
          `剧情简介（仅作画面情境参考，勿排入画面）：${task.playlet.summary}`,
          correction && `上张成图需要修正的问题（勿将以下说明绘入画面）：${correction}`,
          typesetTitle && `${correction ? "重绘时先排好标题，再安排人物和背景。" : ""}交付前逐字核对，缩略图上也要能直接读出「${task.playlet.title}」。`,
        ].filter(Boolean).join("\n");
        const generated = await options.aiClient!.generateImage({
          model: options.aiImageModel,
          referenceImages: [{ type: "file", path: sourceFile }],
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
          await rename(temporary + ".jpg", pending);
        } finally {
          await rm(temporary, { force: true });
          await rm(temporary + ".jpg", { force: true });
        }
      }

      const review = verifyTitle
        ? await reviewCover(options.aiClient!, pending, task.playlet.title, target.title, target.label, options)
        : undefined;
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
          { type: "file", path: sourceFile }, { type: "file", path: rejected },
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
  sourceFile: string,
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
): Promise<TencentHuolongCoverFiles> {
  const landscape = await generateCover("landscape", sourceFile, task, options);
  const portrait = await generateCover("portrait", sourceFile, task, options);
  const ranking = await generateCover("ranking", sourceFile, task, options);
  const card = await generateCover("card", sourceFile, task, options);
  return { landscape, portrait, ranking, card };
}
