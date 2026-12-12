import { buildTextLengthPrompts, type TextLengthPromptInput } from "@dramabridge/platform-prompts";
import type { TextGenerationOptions } from "./types.js";

const defaultAttempts = 3;

export type OptimizeTextLengthOptions = TextLengthPromptInput & {
  client: { generateText: (options: TextGenerationOptions) => Promise<{ text: string }> };
  attempts?: number;
  temperature?: number;
};

function assertPositiveInteger(value: number, code: string) {
  if (!Number.isInteger(value) || value < 1) throw new Error(code);
}

function stripAiTextWrapper(value: string) {
  return value
    .trim()
    .replace(/^```(?:text|markdown|md)?\s*/iu, "")
    .replace(/\s*```$/u, "")
    .trim()
    .replace(/^(?:优化后(?:的)?(?:文案|文本|内容)?|改写后(?:的)?(?:文案|文本|内容)?)\s*[：:]\s*/u, "")
    .replace(/^[“”‘’"]+|[“”‘’"]+$/gu, "")
    .trim();
}

/**
 * Truncates by JavaScript UTF-16 length without leaving an unmatched surrogate.
 * This matches Zod's string max-length validation used by the automation packages.
 */
export function truncateTextToLength(value: string, maxLength: number) {
  assertPositiveInteger(maxLength, "DRAMA_AI_TEXT_MAX_LENGTH_INVALID");
  if (value.length <= maxLength) return value;

  let result = "";
  for (const character of value) {
    if (result.length + character.length > maxLength) break;
    result += character;
  }
  return result.trimEnd();
}

/**
 * Returns the original text when it is already valid. Otherwise it asks the AI
 * to rewrite it, validates every response, and safely truncates the last
 * non-empty rewrite as a final maximum-length guard.
 */
export async function optimizeTextLength(options: OptimizeTextLengthOptions) {
  assertPositiveInteger(options.maxLength, "DRAMA_AI_TEXT_MAX_LENGTH_INVALID");
  const minLength = options.minLength ?? 1;
  assertPositiveInteger(minLength, "DRAMA_AI_TEXT_MIN_LENGTH_INVALID");
  if (minLength > options.maxLength) throw new Error("DRAMA_AI_TEXT_LENGTH_RANGE_INVALID");

  const text = options.text.trim();
  if (text.length >= minLength && text.length <= options.maxLength) return text;

  const attempts = options.attempts ?? defaultAttempts;
  assertPositiveInteger(attempts, "DRAMA_AI_TEXT_ATTEMPTS_INVALID");

  let previousOutput: string | undefined;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const completion = await options.client.generateText({
        ...buildTextLengthPrompts(options, previousOutput),
        maxTokens: Math.min(4_096, Math.max(64, options.maxLength * 2)),
        temperature: options.temperature ?? 0.3,
      });
      previousOutput = stripAiTextWrapper(completion.text);
      if (previousOutput.length >= minLength && previousOutput.length <= options.maxLength) {
        return previousOutput;
      }
      lastError = new Error(
        `DRAMA_AI_TEXT_LENGTH_INVALID: actual=${previousOutput.length} expected=${minLength}-${options.maxLength}`,
      );
    } catch (error) {
      lastError = error;
    }
  }

  const fallback = truncateTextToLength(previousOutput || text, options.maxLength);
  if (fallback.length >= minLength) return fallback;

  throw Object.assign(new Error("DRAMA_AI_TEXT_LENGTH_OPTIMIZATION_FAILED"), {
    cause: lastError,
  });
}
