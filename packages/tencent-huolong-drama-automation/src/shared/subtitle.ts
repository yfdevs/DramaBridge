import {
  buildHuolongMetadataPrompts,
  buildHuolongMetadataRetryPrompt,
  huolongSubtitleInstructions,
} from "@dramabridge/platform-prompts";
import { repairRejectedText, type TextRepairModel } from "@dramabridge/ai-utils";
import { tencentHuolongKeywordValues } from "./constants.js";
import { log } from "./logger.js";
import type {
  TencentHuolongKeyword,
  TencentHuolongRuntimeOptions,
  TencentHuolongTaskPayload,
  TencentHuolongTheme,
} from "./types.js";

function normalizeName(value: string) {
  return value
    .replace(/```(?:text|json)?|```/giu, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^(?:主人公|主角|姓名)\s*[：:]\s*/u, "")
    .normalize("NFKC")
    .replace(/[^\u4e00-\u9fffA-Za-z0-9]/gu, "")
    .slice(0, 9) ?? "";
}

function buildSubtitle(protagonist: string) {
  const name = Array.from(protagonist).slice(0, 9).join("");
  return name.length === 1 ? `${name}的逆袭人生` : `${name}逆袭人生`;
}

export function repairTencentHuolongSubtitle(value: string, options: TencentHuolongRuntimeOptions, reason: string) {
  const models: TextRepairModel[] = [];
  const client = options.aiClient;
  if (client) models.push(async prompt => (await client.generateText({ prompt, temperature: 0, maxTokens: 128 })).text);
  return repairRejectedText({
    value, reason, preferModel: true,
    ...huolongSubtitleInstructions,
    clean: text => text.normalize("NFKC").replace(/[^\u4e00-\u9fffA-Za-z0-9]/gu, ""),
    isValid: text => /^[\u4e00-\u9fffA-Za-z0-9]{2,9}逆袭人生$/u.test(text),
    models,
  });
}

export async function resolveTencentHuolongSubtitle(
  payload: TencentHuolongTaskPayload,
  options: TencentHuolongRuntimeOptions,
) {
  return (await resolveTencentHuolongCreativeMetadata(payload, options)).subtitle;
}

function uniqueKeywords(values: readonly string[]) {
  const allowed = new Set<string>(tencentHuolongKeywordValues);
  return [...new Set(values.filter((value): value is TencentHuolongKeyword => allowed.has(value)))];
}

function parseAiMetadata(text: string) {
  const cleaned = text.replace(/```(?:json)?|```/giu, "").trim();
  const jsonText = cleaned.match(/\{[\s\S]*\}/u)?.[0];
  let record: Record<string, unknown> = {};
  if (jsonText) {
    try {
      const parsed: unknown = JSON.parse(jsonText);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        record = parsed as Record<string, unknown>;
      }
    } catch {
      record = {};
    }
  }

  const keywordValues = Array.isArray(record.keywords)
    ? record.keywords.filter((value): value is string => typeof value === "string")
    : [];
  const mentionedKeywords = tencentHuolongKeywordValues.filter((keyword) => cleaned.includes(keyword));
  const protagonistValue = typeof record.protagonistName === "string"
    ? record.protagonistName
    : cleaned.match(/(?:主人公|主角|姓名)\s*[：:]\s*([^\s,，}\]"']+)/u)?.[1] ??
      (!jsonText && !cleaned.includes("[") && !cleaned.includes("{") ? cleaned : "");
  return {
    protagonistName: normalizeName(protagonistValue),
    keywords: uniqueKeywords([...keywordValues, ...mentionedKeywords]),
    era: ["古代", "近代", "现代", "当代"].includes(String(record.era)) ? record.era as TencentHuolongTaskPayload["era"] : undefined,
    isCostume: typeof record.isCostume === "boolean" ? record.isCostume ? "是" as const : "否" as const : undefined,
  };
}

function groundedName(name: string, evidence: string) {
  const normalized = evidence.normalize("NFKC").replace(/[^\u4e00-\u9fffA-Za-z0-9]/gu, "");
  return name && normalized.includes(name) ? name : "";
}

const themeKeywordFallback: Record<TencentHuolongTheme, readonly TencentHuolongKeyword[]> = {
  玄幻: ["玄幻", "古装"],
  异能: ["奇幻", "都市"],
  武侠: ["武侠", "古装"],
  仙侠: ["玄幻", "古装"],
  都市: ["都市", "情感"],
  历史: ["年代剧", "古装"],
  悬疑: ["犯罪", "公安刑侦"],
  末世: ["科幻", "探险"],
  重生: ["都市", "情感"],
  穿越: ["古装", "奇幻"],
  系统: ["奇幻", "喜剧"],
  搞笑: ["喜剧", "都市"],
  灵异: ["奇幻", "探险"],
  古风: ["古装", "情感"],
  青春: ["青春校园", "情感"],
  言情: ["情感", "都市"],
};

function fallbackKeywords(payload: TencentHuolongTaskPayload) {
  const text = `${payload.title}\n${payload.summary}`;
  const matched: TencentHuolongKeyword[] = [];
  const rules: ReadonlyArray<readonly [TencentHuolongKeyword, RegExp]> = [
    ["主旋律", /主旋律|家国|时代楷模|英雄/u],
    ["脱贫攻坚", /脱贫|扶贫|致富/u],
    ["青春校园", /青春|校园|学生|大学|高中/u],
    ["职业剧", /职场|职业|医生|律师|教师|公司/u],
    ["情感", /爱情|恋爱|婚姻|家庭|亲情|情感|甜宠/u],
    ["都市", /都市|城市|总裁|豪门|现代/u],
    ["喜剧", /喜剧|搞笑|爆笑|幽默/u],
    ["古装", /古装|古代|宫廷|皇帝|王妃|侯府/u],
    ["科幻", /科幻|未来|机器人|人工智能|星际/u],
    ["奇幻", /奇幻|异能|灵异|妖|魔法/u],
    ["玄幻", /玄幻|修仙|仙侠|仙尊|神界/u],
    ["公安刑侦", /公安|刑侦|警察|破案/u],
    ["乡村", /乡村|农村|村庄|返乡/u],
    ["犯罪", /犯罪|凶手|命案|罪案/u],
    ["年代剧", /年代|民国|八十年代|九十年代/u],
    ["探险", /探险|冒险|寻宝|荒岛/u],
    ["美食", /美食|厨师|餐厅|烹饪/u],
    ["武侠", /武侠|江湖|侠客|武林/u],
    ["体育竞技", /体育|竞技|篮球|足球|运动员/u],
    ["战争军旅", /战争|军旅|军人|战场|抗战/u],
  ];
  for (const [keyword, pattern] of rules) {
    if (pattern.test(text)) matched.push(keyword);
  }
  return uniqueKeywords([...matched, ...themeKeywordFallback[payload.themeType]]);
}

export type TencentHuolongCreativeMetadata = {
  protagonistName: string;
  subtitle: string;
  keywords: TencentHuolongKeyword[];
  era?: TencentHuolongTaskPayload["era"];
  isCostume?: TencentHuolongTaskPayload["isCostume"];
};

export async function resolveTencentHuolongCreativeMetadata(
  payload: TencentHuolongTaskPayload,
  options: TencentHuolongRuntimeOptions,
  loadAdditionalContext?: () => Promise<string | undefined>,
): Promise<TencentHuolongCreativeMetadata> {
  let protagonist = normalizeName(payload.protagonistName ?? "");
  const requiresKeywords = payload.isAiRealPersonShortDrama === "是";
  let keywords = requiresKeywords ? uniqueKeywords(payload.keywords) : [];
  let era = payload.era;
  let isCostume = payload.isCostume;
  if (!protagonist || (requiresKeywords && (keywords.length < 2 || !era || !isCostume))) {
    if (!options.aiClient) throw new Error("TENCENT_HUOLONG_DRAMA_AI_CLIENT_REQUIRED_FOR_METADATA");
    const evidence = `${payload.title}\n${payload.summary}`;
    let context: string | undefined;
    for (const attempt of [1, 2]) {
      const prompts = buildHuolongMetadataPrompts(payload, {
        era, isCostume, protagonist, requiresKeywords, keywords, keywordValues: tencentHuolongKeywordValues,
      });
      const result = await options.aiClient.generateText({
        ...prompts,
        prompt: attempt === 1 ? prompts.prompt : buildHuolongMetadataRetryPrompt(prompts.prompt, context),
        maxTokens: attempt === 1 ? 1024 : 2048,
        temperature: 0,
      });
      const truncated = result.finishReason === "length";
      if (!truncated) {
        const analyzed = parseAiMetadata(result.text);
        protagonist ||= groundedName(analyzed.protagonistName, `${evidence}\n${context ?? ""}`);
        if (requiresKeywords) keywords = uniqueKeywords([...keywords, ...analyzed.keywords]);
        era ??= analyzed.era;
        isCostume ??= analyzed.isCostume;
      }
      const missing = [
        !protagonist && "主人公姓名",
        requiresKeywords && !era && "年代",
        requiresKeywords && !isCostume && "是否古装",
      ].filter(Boolean);
      if (attempt === 2 || (!truncated && !missing.length)) break;
      log(options, `[tencent-huolong-drama] ${truncated ? "元数据回复被截断" : `缺少${missing.join("、")}`}，补充分析一次`);
      context = await loadAdditionalContext?.();
    }
    log(options, `[tencent-huolong-drama] AI 元数据分析完成：关键词=${keywords.join("、") || "未识别"}`);
  }

  if (!protagonist) throw new Error("TENCENT_HUOLONG_DRAMA_PROTAGONIST_NOT_FOUND: 两次分析仍无法确认主人公姓名，请在任务资料中补充 protagonistName");
  if (requiresKeywords && keywords.length < 2) {
    keywords = uniqueKeywords([...keywords, ...fallbackKeywords(payload)]);
  }

  if (requiresKeywords && !era) throw new Error("TENCENT_HUOLONG_DRAMA_PERIOD_NOT_FOUND: 无法确认AI仿真人剧年代，请在任务资料中补充 era（古代/近代/现代/当代）");
  if (requiresKeywords && !isCostume) throw new Error("TENCENT_HUOLONG_DRAMA_COSTUME_NOT_FOUND: 无法确认是否古装，请在任务资料中补充 isCostume（是/否）");
  if (requiresKeywords && keywords.length < 2) {
    throw new Error("TENCENT_HUOLONG_DRAMA_KEYWORDS_NOT_FOUND");
  }

  const selectedKeywords = requiresKeywords ? keywords.slice(0, 2) : [];
  const subtitle = buildSubtitle(protagonist);
  log(options, `[tencent-huolong-drama] 副标题已生成：${subtitle}`);
  log(
    options,
    requiresKeywords
      ? `[tencent-huolong-drama] AI真人短剧关键词已确定：${selectedKeywords.join("、")}`
      : "[tencent-huolong-drama] 非AI真人短剧，无需填写关键词",
  );
  return { protagonistName: protagonist, subtitle, keywords: selectedKeywords, era, isCostume };
}
