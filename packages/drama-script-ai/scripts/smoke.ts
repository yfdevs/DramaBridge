import { readFile } from "node:fs/promises";
import { runScriptAi, type ScriptAiConfig } from "../src/index.js";

// The consumer supplies this JSON file; no .env or implicit application settings.
const configPath = process.argv[2];
if (!configPath) throw new Error("用法：pnpm --filter @dramabridge/drama-script-ai smoke <调用方配置.json>");
const config = JSON.parse(await readFile(configPath, "utf8")) as ScriptAiConfig;
try {
  console.log(JSON.stringify(await runScriptAi(config, { action: "test" }), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "调用失败");
  process.exitCode = 1;
}
