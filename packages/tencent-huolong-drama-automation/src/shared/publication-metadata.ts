import { parseAiJsonObject } from "@dramabridge/ai";
import { buildHuolongSummaryPrompts } from "@dramabridge/platform-prompts";
import { log } from "./logger.js";
import { loadTencentHuolongMetadataContext } from "./metadata-context.js";
import { resolveTencentHuolongCreativeMetadata } from "./subtitle.js";
import type { ClaimedTencentHuolongDramaTask, TencentHuolongRuntimeOptions } from "./types.js";

const completeEnding = /[。！？!?][”’」』）)]?$/u;

export function summaryIssue(text: string) {
  if (!text || !/\p{Script=Han}/u.test(text)) return "缺少中文剧情正文";
  if (/^(?:暂无(?:剧情|简介|内容)|(?:剧情)?资料不足|无法(?:确认|撰写|生成))/u.test(text)) return "缺少有效剧情";
  // Match the form's UTF-16 maxlength, including punctuation and whitespace.
  if (text.length > 100) return `共${text.length}个字符，超过100个字符`;
  if (/^(?:剧情)?(?:内容)?简介\s*[：:]|[\r\n`#]|\uFFFD/u.test(text)) return "包含标签、换行或异常字符";
  if (/(?:…|\.{2,}|未完待续|下回分解)|[，、：；,;:]\s*[。！？!?]$/u.test(text)
    || !completeEnding.test(text)) return "剧情没有完整收句";
  return undefined;
}

export async function prepareTencentHuolongPublicationMetadata(
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
) {
  const client = options.aiClient;
  if (!client) throw new Error("TENCENT_HUOLONG_DRAMA_AI_CLIENT_REQUIRED_FOR_SUMMARY");
  const payload = task.playlet;
  let context = await loadTencentHuolongMetadataContext(task, options, { localOnly: true });
  let additional: Promise<string | undefined> | undefined;
  const supplement = () => additional ??= loadTencentHuolongMetadataContext(task, options);
  const metadata = await resolveTencentHuolongCreativeMetadata(payload, options, async () => {
    context ??= await supplement();
    return context;
  });

  // Missing optional text should not discard usable plot evidence in the task.
  const trySupplement = () => supplement().catch(error => {
    log(options, `[tencent-huolong-drama] 未能补取剧情资料：${String(error)}`);
    return undefined;
  });
  if (!context && !additional && !completeEnding.test(payload.summary)) context = await trySupplement();
  if (!payload.summary && !context) throw new Error("腾讯火龙缺少剧情资料，无法生成简介，请补充原简介或剧本");

  const story = { ...payload, protagonistName: metadata.protagonistName };
  let correction = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = await client.generateText({
      ...buildHuolongSummaryPrompts(story, context, correction),
      temperature: 0.2, maxTokens: 1024,
    });
    let summary = "";
    if (result.finishReason === "length") {
      correction = "模型回复被截断";
    } else {
      try {
        const data = parseAiJsonObject(result.text);
        if (typeof data.summary === "string") summary = data.summary.trim();
        correction = summaryIssue(summary) ?? "";
        if (summary && summary === payload.summary.trim()) correction = "照抄原简介，未重新撰写";
      } catch {
        correction = "未返回规定的 JSON 格式";
      }
    }
    if (!correction) {
      log(options, `[tencent-huolong-drama] AI 已重写并校验简介，共${summary.length}个字符`);
      return { ...metadata, summary };
    }
    log(options, `[tencent-huolong-drama] 简介检查未通过（${attempt}/3）：${correction}`);
    if (!summary && attempt < 3 && !context && !additional) context = await trySupplement();
  }
  throw new Error(`TENCENT_HUOLONG_DRAMA_SUMMARY_INVALID: AI 三次生成的简介均未通过检查，${correction}`);
}
