import { buildTaobaoEpisodeMetadataPrompts, TAOBAO_MAX_SYNOPSIS_CHARACTERS } from "@dramabridge/platform-prompts";
import { parseAiJsonObject, type DramaAiClient } from "@dramabridge/ai";
import { findFiles } from "@dramabridge/file-utils";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import * as mammoth from "mammoth";
import { z } from "zod";
import {
  TAOBAO_DRAMA_COLLECTION_PROPERTY_TAGS,
  TAOBAO_DRAMA_FIXED_FIELDS,
  taobaoEpisodeBatchRanges,
} from "./constants.js";
import { taobaoMaterialRoot } from "./local-materials.js";
import { log } from "./logger.js";
import type {
  TaobaoBatchUploadTask,
  TaobaoCollectionMetadata,
  TaobaoDramaRuntimeOptions,
} from "./types.js";

const MAX_SYNOPSIS_FILES = 8;
const MAX_SYNOPSIS_FILE_BYTES = 8 * 1024 * 1024;

export type TaobaoEpisodeMetadata = {
  dramaTag: string;
  mainActors?: string;
  episodeSummaries: string[];
  synopsisText?: string;
  synopsisSource?: string;
};

function replacementCharacterCount(value: string) {
  return value.split("").filter((character) => character === "\uFFFD").length;
}

function decodeText(buffer: Buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString("utf16le");
  const utf8 = buffer.toString("utf8").replace(/^\uFEFF/, "");
  if (replacementCharacterCount(utf8) <= Math.max(1, utf8.length / 200)) return utf8;
  try {
    return new TextDecoder("gb18030").decode(buffer).replace(/^\uFEFF/, "");
  } catch {
    return utf8;
  }
}

function synopsisPriority(file: string) {
  const normalized = file.replace(/\\/g, "/");
  return Number(!/剧情资料|简介|剧情|梗概|故事|介绍/.test(normalized));
}

async function readSynopsisFile(file: string) {
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile() || info.size <= 0 || info.size > MAX_SYNOPSIS_FILE_BYTES) return "";
  const extension = path.extname(file).toLowerCase();
  if (extension === ".docx") {
    return (await mammoth.extractRawText({ path: file })).value.split("\0").join("").trim();
  }
  if (extension === ".doc") {
    // Mammoth cannot decode the legacy binary DOC format. Ignore it without blocking upload.
    return "";
  }
  return decodeText(await readFile(file)).split("\0").join("").trim();
}

export async function collectTaobaoSynopsis(resourceDir: string): Promise<{
  text?: string;
  source?: string;
}> {
  const candidates = (await findFiles("**/*.{txt,md,docx,doc}", {
    caseSensitiveMatch: false,
    cwd: resourceDir,
    deep: 9,
  }))
    .sort((left, right) => synopsisPriority(left) - synopsisPriority(right)
      || left.localeCompare(right, "zh-CN", { numeric: true }))
    .slice(0, MAX_SYNOPSIS_FILES);
  let remaining = TAOBAO_MAX_SYNOPSIS_CHARACTERS;
  const sections: string[] = [];
  const sources: string[] = [];
  for (const file of candidates) {
    if (remaining <= 0) break;
    const content = await readSynopsisFile(file).catch(() => "");
    if (!content) continue;
    const clipped = content.slice(0, remaining);
    remaining -= clipped.length;
    const relative = path.relative(resourceDir, file);
    sources.push(relative);
    sections.push(`【${relative}】\n${clipped}`);
  }
  return {
    text: sections.join("\n\n") || undefined,
    source: sources.join("；") || undefined,
  };
}

const generatedMetadataSchema = z.object({
  tag: z.string().trim().min(1).max(12),
  mainActors: z.unknown().optional(),
  episodes: z.array(z.object({
    episode: z.coerce.number().int().positive(),
    summary: z.string().trim().min(1).max(40),
  })),
});

function cleanMainActors(value: unknown): string | undefined {
  const text = (typeof value === "string" ? value : Array.isArray(value)
    ? value.filter((name): name is string => typeof name === "string").map(name => name.trim()).filter(Boolean).join("、")
    : "").trim();
  if (!text || /^(?:未知|无|暂无|不详|未提供|无法确定|无法生成|未提及|null|undefined|n\/?a)$/iu.test(text)) return undefined;
  return text;
}

function cleanTag(value: string) {
  return value.replace(/^#+/, "").replace(/[\s#，,。；;|｜]/g, "").slice(0, 8);
}

function cleanSummary(value: string) {
  return value
    .replace(/^第?[一二三四五六七八九十百千万零〇两\d]+集\s*[|｜:：、-]?\s*/u, "")
    .replace(/[\s#|｜]/g, "")
    .replace(/[。！!？?，,；;：:、]+$/u, "")
    .slice(0, 14);
}

function validateGeneratedMetadata(
  value: unknown,
  startEpisode: number,
  endEpisode: number,
): Pick<TaobaoEpisodeMetadata, "dramaTag" | "episodeSummaries" | "mainActors"> {
  const parsed = generatedMetadataSchema.parse(value);
  const byEpisode = new Map(parsed.episodes.map((episode) => [episode.episode, cleanSummary(episode.summary)]));
  const episodeSummaries = Array.from(
    { length: endEpisode - startEpisode + 1 },
    (_, index) => byEpisode.get(startEpisode + index) ?? "",
  );
  const invalid = episodeSummaries.findIndex((summary) => summary.length < 4);
  if (invalid >= 0) {
    throw new Error(`TAOBAO_DRAMA_AI_EPISODE_SUMMARY_MISSING: episode=${startEpisode + invalid}`);
  }
  const dramaTag = cleanTag(parsed.tag);
  if (!dramaTag) throw new Error("TAOBAO_DRAMA_AI_TAG_INVALID");
  return { dramaTag, episodeSummaries, mainActors: cleanMainActors(parsed.mainActors) };
}

async function generateMetadata(
  client: DramaAiClient,
  task: TaobaoBatchUploadTask,
  synopsisText?: string,
  episodeNumbers?: number[],
) {
  let dramaTag = "";
  let mainActors: string | undefined;
  let model = "";
  const episodeSummaries: string[] = Array(task.episodeCount).fill("");
  const selectedRanges: Array<{ start: number; end: number }> = [];
  for (const index of [...(episodeNumbers ?? [])].sort((a, b) => a - b)) {
    const last = selectedRanges[selectedRanges.length - 1];
    if (last && index === last.end + 1 && index - last.start < 50) last.end = index;
    else selectedRanges.push({ start: index, end: index });
  }
  for (const range of episodeNumbers ? selectedRanges : taobaoEpisodeBatchRanges(task.episodeCount)) {
    let lastError: unknown;
    let generated: Pick<TaobaoEpisodeMetadata, "dramaTag" | "episodeSummaries" | "mainActors"> | undefined;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const completion = await client.generateText({
          ...buildTaobaoEpisodeMetadataPrompts(task, range.start, range.end, synopsisText),
          maxTokens: Math.max(2_000, (range.end - range.start + 1) * 50),
          temperature: 0.2,
        });
        generated = validateGeneratedMetadata(
          parseAiJsonObject(completion.text),
          range.start,
          range.end,
        );
        dramaTag ||= generated.dramaTag;
        mainActors ||= generated.mainActors;
        model = completion.model;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!generated) throw lastError;
    generated.episodeSummaries.forEach((summary, index) => { episodeSummaries[range.start - 1 + index] = summary; });
  }
  return { dramaTag, episodeSummaries, mainActors: mainActors ?? TAOBAO_DRAMA_FIXED_FIELDS.mainActors, model };
}

export async function prepareTaobaoEpisodeMetadata(
  task: TaobaoBatchUploadTask,
  options: TaobaoDramaRuntimeOptions,
): Promise<TaobaoEpisodeMetadata> {
  if (
    task.dramaTag
    && task.episodeSummaries?.length === task.episodeCount
    && (options.collectionUploadPlan?.missingEpisodeNumbers
      ? options.collectionUploadPlan.missingEpisodeNumbers.every(index => task.episodeSummaries![index - 1]?.trim())
      : task.episodeSummaries.every((summary) => summary.trim()))
  ) {
    log(options, `[taobao-drama] 使用数据库中已缓存的标签和 ${task.episodeCount} 集概括`);
    return {
      dramaTag: task.dramaTag,
      mainActors: cleanMainActors(task.mainActors) ?? TAOBAO_DRAMA_FIXED_FIELDS.mainActors,
      episodeSummaries: task.episodeSummaries,
      synopsisText: task.synopsisText,
      synopsisSource: task.synopsisSource,
    };
  }
  if (!options.aiClientFactory) throw new Error("TAOBAO_DRAMA_AI_CLIENT_REQUIRED: 请先配置全局 AI 接口");
  const resourceDir = path.join(taobaoMaterialRoot(options), task.originalTitle);
  const synopsis = await collectTaobaoSynopsis(resourceDir);
  log(options, task.summary?.trim()
    ? `[taobao-drama] 将使用任务提供的剧情简介生成文案${synopsis.text ? `，并补充本地简介资料：${synopsis.source}` : ""}`
    : synopsis.text
      ? `[taobao-drama] 已读取简介资料：${synopsis.source}`
      : "[taobao-drama] 任务未提供简介，也未找到可读取的简介文件，将使用剧名和百度链接生成文案");
  const generated = await generateMetadata(options.aiClientFactory(), task, synopsis.text,
    options.collectionUploadPlan && options.collectionUploadPlan.missingEpisodeNumbers.length < task.episodeCount
      ? options.collectionUploadPlan.missingEpisodeNumbers : undefined);
  const metadata: TaobaoEpisodeMetadata = {
    dramaTag: generated.dramaTag,
    mainActors: generated.mainActors,
    episodeSummaries: generated.episodeSummaries,
    synopsisText: synopsis.text,
    synopsisSource: synopsis.source,
  };
  log(options, `[taobao-drama] AI 文案生成完成：标签=${metadata.dramaTag}，集数=${options.collectionUploadPlan?.missingEpisodeNumbers.length ?? metadata.episodeSummaries.length}，模型=${generated.model}`);
  return metadata;
}

export function formatTaobaoVideoDescription(episodeIndex: number, summary: string) {
  return `第${episodeIndex}集|${cleanSummary(summary)}`.slice(0, 30);
}

const femaleAudiencePattern = /女主|千金|王妃|嫡女|女帝|娇妻|萌宝|甜宠|闪婚|先婚后爱|追妻|替嫁|带球跑|女性成长|古代言情|现代言情/;

function cleanTaobaoCollectionSynopsis(value: string) {
  return value
    .replace(/^\s*【[^\n】]+】\s*$/gmu, "")
    .replace(/^\s*根据您上传的[^\n]*$/gmu, "")
    .replace(/\*\*/g, "")
    .replace(/^\s*>\s?/gmu, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractTaobaoCollectionSynopsis(value?: string) {
  if (!value?.trim()) return "";
  const text = value.replace(/\r\n?/g, "\n");
  const heading = /(?:^|\n)\s{0,3}#{0,6}\s*(?:故事|剧情|内容|作品|短剧)(?:简介|梗概)[^\n]*\n/u.exec(text);
  let synopsis = heading ? text.slice(heading.index + heading[0].length) : text;
  const boundary = synopsis.search([
    /^\s*-{3,}\s*$/mu,
    /^\s*#{1,6}\s+/mu,
    /^\s*(?:男主|女主|男配|女配|角色|人物)(?:简介|介绍)\s*[：:]?/mu,
    /^\s*第\s*1\s*集\s*[：:|｜]/mu,
    /^\s*【[^\n】]+】\s*$/mu,
  ].reduce((combined, pattern) => new RegExp(
    `${combined.source}|${pattern.source}`,
    "mu",
  )));
  if (boundary >= 0) synopsis = synopsis.slice(0, boundary);
  return cleanTaobaoCollectionSynopsis(synopsis).slice(0, 3_000);
}

export function resolveTaobaoCollectionSynopsis(
  taskSummary: string | undefined,
  synopsisText: string | undefined,
) {
  const taskSynopsis = cleanTaobaoCollectionSynopsis(taskSummary ?? "").slice(0, 3_000);
  const fileSynopsis = extractTaobaoCollectionSynopsis(synopsisText);
  if (taskSynopsis.length >= 100) return taskSynopsis;
  if (fileSynopsis.length >= 100) return fileSynopsis;
  return taskSynopsis || fileSynopsis;
}

export function ensureTaobaoCollectionSynopsis(options: {
  title: string;
  dramaTag: string;
  episodeSummaries: string[];
  taskSummary?: string;
  synopsisText?: string;
}) {
  let summary = resolveTaobaoCollectionSynopsis(options.taskSummary, options.synopsisText);
  if (summary.length >= 100) return summary;

  const episodeHighlights = options.episodeSummaries
    .map(cleanSummary)
    .filter(Boolean)
    .slice(0, 6);
  const additions = [
    summary
      ? "剧情围绕主要人物的经历逐步展开，在接连发生的矛盾、选择与挑战中持续推动故事发展"
      : `《${options.title}》是一部以${options.dramaTag || "人物成长"}为主题的短剧，讲述主要人物面对现实困境并寻找解决办法的故事`,
    episodeHighlights.length > 0
      ? `故事包含${episodeHighlights.join("、")}等情节，人物关系和事件走向也在过程中不断发生变化`
      : "随着矛盾不断升级，人物关系、目标与处境也随之发生变化，并逐步走向最终的选择",
    "全剧通过连续而完整的情节呈现人物的成长、抉择与情感变化，使故事主线得到充分展开",
  ];
  for (const addition of additions) {
    if (summary.length >= 100) break;
    summary = `${summary}${summary && !/[。！？!?]$/u.test(summary) ? "。" : ""}${addition}`;
  }
  return summary.slice(0, 3_000);
}

export function createTaobaoCollectionMetadata(
  task: TaobaoBatchUploadTask,
  metadata: TaobaoEpisodeMetadata,
): TaobaoCollectionMetadata {
  const source = `${task.title ?? task.originalTitle}\n${metadata.dramaTag}\n${metadata.synopsisText ?? ""}`;
  const propertyTag = TAOBAO_DRAMA_COLLECTION_PROPERTY_TAGS.find((tag) =>
    source.includes(tag)
  );
  return {
    title: task.title ?? task.originalTitle,
    mainActors: cleanMainActors(metadata.mainActors) ?? TAOBAO_DRAMA_FIXED_FIELDS.mainActors,
    summary: ensureTaobaoCollectionSynopsis({
      title: task.title ?? task.originalTitle,
      dramaTag: metadata.dramaTag,
      episodeSummaries: metadata.episodeSummaries,
      taskSummary: task.summary,
      synopsisText: metadata.synopsisText,
    }),
    episodeCount: task.episodeCount,
    guaranteePlanType: task.guaranteePlanType,
    offsiteRankPlatform: task.offsiteRankPlatform,
    offsiteRankScreenshotUrls: task.offsiteRankScreenshotUrls,
    shortDramaType: task.shortDramaType ?? "AI动漫短剧",
    shortDramaTags: task.shortDramaTags?.length
      ? task.shortDramaTags
      : ["AI动漫解说漫", ...(propertyTag ? [propertyTag] : [])],
    audience: task.audience ?? (femaleAudiencePattern.test(source) ? "女" : "男"),
  };
}

export function taobaoContentTags(title: string, dramaTag: string) {
  const dramaTitle = title.trim().replace(/^#+/, "");
  return [...new Set(["AI短剧", cleanTag(dramaTag), dramaTitle].filter(Boolean))];
}

export function formatTaobaoHashtags(title: string, dramaTag: string) {
  return taobaoContentTags(title, dramaTag).map((tag) => `#${tag}`).join(" ");
}
