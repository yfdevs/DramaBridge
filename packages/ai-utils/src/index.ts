import { buildRejectedTextPrompt } from "@dramabridge/platform-prompts";

export type TextRepairModel = (prompt: string) => Promise<string>;

/** A value already rejected by the form cannot be reused. */
export async function repairRejectedText(options: {
  value: string;
  field: string;
  reason: string;
  rules: string;
  clean: (value: string) => string;
  isValid: (value: string) => boolean;
  models: readonly TextRepairModel[];
  preferModel?: boolean;
}) {
  const acceptable = (text: string) => text !== options.value && options.isValid(text);
  const cleaned = options.clean(options.value);
  if (!options.preferModel && acceptable(cleaned)) return cleaned;
  const prompt = buildRejectedTextPrompt(options);
  for (const generate of options.models) {
    let result: string;
    try { result = (await generate(prompt)).trim(); }
    catch { continue; }
    if (acceptable(result)) return result;
  }
  if (acceptable(cleaned)) return cleaned;
  throw new Error(`TEXT_REPAIR_FAILED: ${options.field}；${options.reason}；未取得通过校验的修复值`);
}
