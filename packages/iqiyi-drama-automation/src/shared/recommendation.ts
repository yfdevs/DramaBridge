import { buildIqiyiRecommendationPrompts } from "@dramabridge/platform-prompts";
import { log } from "./logger.js";
import type { IqiyiDramaRuntimeOptions, IqiyiDramaTaskPayload } from "./types.js";

const recommendationMinimumLength = 4;
const recommendationMaximumLength = 10;
const recommendationGenerationAttempts = 3;

function recommendationLength(value: string) {
  return Array.from(value).length;
}

export function validIqiyiRecommendation(value: string) {
  const normalized = value.trim();
  const length = recommendationLength(normalized);
  return !/[\r\n]/u.test(normalized)
    && length >= recommendationMinimumLength
    && length <= recommendationMaximumLength;
}

function normalizeAiRecommendation(value: string) {
  return value
    .replace(/```(?:text)?|```/giu, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^(?:一句话)?推荐(?:语)?\s*[：:]\s*/u, "")
    .replace(/^[“”‘’"'《》]+|[“”‘’"'《》]+$/gu, "")
    .replace(/[。！？!?,，；;：:]+$/gu, "")
    .replace(/\s+/gu, "")
    .trim() ?? "";
}

export async function resolveIqiyiRecommendation(
  playlet: IqiyiDramaTaskPayload,
  options: IqiyiDramaRuntimeOptions,
) {
  const title = playlet.title.trim();
  if (validIqiyiRecommendation(title)) {
    log(options, `[iqiyi-drama] recommendation reused title: ${title}`);
    return title;
  }
  if (!options.aiClient) throw new Error("DRAMA_AI_API_KEY_REQUIRED");

  let previousOutput: string | undefined;
  let lastError: unknown;
  for (let attempt = 1; attempt <= recommendationGenerationAttempts; attempt += 1) {
    try {
      const result = await options.aiClient.generateText({
        ...buildIqiyiRecommendationPrompts(playlet, previousOutput),
        maxTokens: 32,
        temperature: 0.6,
      });
      previousOutput = normalizeAiRecommendation(result.text);
      if (validIqiyiRecommendation(previousOutput)) {
        log(options, `[iqiyi-drama] AI recommendation ready: ${previousOutput}`);
        return previousOutput;
      }
      lastError = new Error(
        `AI推荐语长度不符合4至10字：${previousOutput || "空"}`,
      );
      log(options, `[iqiyi-drama] invalid AI recommendation, retrying: ${attempt}/${recommendationGenerationAttempts}`);
    } catch (error) {
      lastError = error;
      log(options, `[iqiyi-drama] AI recommendation generation failed: ${attempt}/${recommendationGenerationAttempts}`);
    }
  }

  throw Object.assign(new Error("IQIYI_DRAMA_AI_RECOMMENDATION_INVALID"), {
    cause: lastError,
  });
}
