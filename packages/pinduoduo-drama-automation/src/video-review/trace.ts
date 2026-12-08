import { appendFile } from "node:fs/promises";
import path from "node:path";
import type { ScriptAiConfig } from "@dramabridge/drama-script-ai";

export function traceRepair(directory: string, ai: ScriptAiConfig): ScriptAiConfig {
  return { ...ai, onTrace: async (title, detail) => {
    const safe = detail.replace(/https?:\/\/[^\s"<>]+/gi, "[链接]");
    await appendFile(path.join(directory, "执行日志.txt"), `\n[${new Date().toISOString()}] ${title}\n${safe}\n`, "utf8");
    await ai.onTrace?.(title, safe);
  } };
}
