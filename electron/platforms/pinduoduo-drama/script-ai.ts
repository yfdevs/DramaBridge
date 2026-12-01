import { app, safeStorage, shell } from "electron";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { runScriptAi, normalizeBaseUrl, createWorkbuddyFetch, type ScriptAiConfig } from "@dramabridge/drama-script-ai";
import { emitIpcEvent, trpcIpc } from "../../ipc/registry";
import { createValidatedStore } from "../../core/config-store";
import { reviewPinduoduoDramaVideo, PINDUODUO_REVIEW_TEMPLATES, type PinduoduoReviewState } from "@dramabridge/pinduoduo-drama-automation";
import { transcribeJianyingVideo } from "../jianying/transcription";
import { readWorkbuddyCatalog } from "./workbuddy-catalog";

const configSchema = z.object({
  source: z.enum(["workbuddy", "custom"]),
  model: z.string().trim().min(1).max(200), baseUrl: z.string().trim().max(2000).default(""),
  api: z.enum(["openai-completions", "openai-responses", "anthropic-messages"]),
  maxTokens: z.number().int().min(128).max(32768), timeoutMs: z.number().int().min(1000).max(600000),
  reviewPrompt: z.string().trim().min(1).max(20000).default(PINDUODUO_REVIEW_TEMPLATES[0].prompt),
  apiKey: z.string().max(16000).optional(), clearApiKey: z.boolean().optional(),
});
const requestSchema = z.object({ action: z.enum(["test", "analyze", "rewrite"]), script: z.string().max(120000).optional(), instructions: z.string().max(12000).optional() });
const workbuddySchema = z.array(z.object({ id: z.string().min(1), name: z.string().optional(), url: z.string(), apiKey: z.string().optional(), vendor: z.string().optional(), useCustomProtocol: z.boolean().optional() }));

// WorkBuddy owns this file format. It is read only on an explicit import request;
// DramaBridge's own configuration is persisted exclusively through electron-store.
async function workbuddyModels() {
  try {
    return workbuddySchema.parse(JSON.parse(await readFile(path.join(homedir(), ".workbuddy", "models.json"), "utf8")))
      .filter(model => model.vendor === "Custom" && !model.useCustomProtocol && /^https?:\/\//.test(model.url));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("未找到 WorkBuddy 自定义模型配置，请手动填写模型接口");
    throw new Error("无法读取 WorkBuddy 自定义模型配置，请检查文件格式或手动填写");
  }
}

export function registerPinduoduoScriptAiHandlers(getDirectories: () => { materialRoot: string; outputRoot: string }) {
  const store = createValidatedStore({ name: "pinduoduo-drama-script-ai", defaults: {
    source: "workbuddy", model: "minimax-m3.1-flash", baseUrl: "", api: "openai-completions", maxTokens: 4096, timeoutMs: 50000, encryptedApiKey: "", reviewPrompt: String(PINDUODUO_REVIEW_TEMPLATES[0].prompt),
  } });
  let active: AbortController | undefined;
  let reviewState: PinduoduoReviewState = { status: "idle", steps: [] };
  const publishReview = () => emitIpcEvent("pinduoduo-drama:script-ai:review:changed", reviewState);
  const modelConfig = (): ScriptAiConfig => {
    const config = configSchema.parse(publicConfig());
    let apiKey = "";
    try { if (config.source === "custom" && store.get("encryptedApiKey")) apiKey = safeStorage.decryptString(Buffer.from(store.get("encryptedApiKey"), "base64")); }
    catch { throw new Error("无法解密 API Key，请重新填写密钥"); }
    return config.source === "workbuddy"
      ? { source: "workbuddy", model: config.model, maxTokens: config.maxTokens, timeoutMs: config.timeoutMs, fetch: createWorkbuddyFetch({ discoveryPath: path.join(homedir(), ".workbuddy", "wbipc", "endpoint.json") }) }
      : { ...config, source: "custom", apiKey };
  };
  app.on("before-quit", () => active?.abort());
  const publicConfig = () => {
    const { encryptedApiKey, ...config } = store.store;
    return { ...config, ...(config.source === "workbuddy" ? { baseUrl: "" } : {}), hasApiKey: !!encryptedApiKey };
  };
  const save = (input: unknown) => {
    if (active) throw new Error("请等待当前调用结束后再修改模型配置");
    const { apiKey, clearApiKey, ...config } = configSchema.parse(input);
    if (config.source === "workbuddy") { config.baseUrl = ""; config.api = "openai-completions"; }
    else config.baseUrl = normalizeBaseUrl(config.baseUrl, config.api);
    let encryptedApiKey = store.get("encryptedApiKey");
    // Do not send a previous provider's key to a newly selected host.
    if (config.source === "workbuddy" || clearApiKey || (store.get("baseUrl") && new URL(config.baseUrl).origin !== new URL(store.get("baseUrl")).origin)) encryptedApiKey = "";
    if (apiKey?.trim()) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("系统密钥加密服务不可用，暂时无法保存 API Key");
      encryptedApiKey = safeStorage.encryptString(apiKey.trim()).toString("base64");
    }
    store.store = { ...config, encryptedApiKey };
    return publicConfig();
  };
  trpcIpc.handle("pinduoduo-drama:script-ai:config:get", publicConfig);
  trpcIpc.handle("pinduoduo-drama:script-ai:config:save", (_event, input: unknown) => save(input));
  trpcIpc.handle("pinduoduo-drama:script-ai:workbuddy:list", async () =>
    (await workbuddyModels()).map(model => ({ id: model.id, name: model.name || model.id })));
  trpcIpc.handle("pinduoduo-drama:script-ai:workbuddy:builtins", async () => {
    try {
      return await readWorkbuddyCatalog({ configDir: path.join(homedir(), ".workbuddy"), authPath: path.join(homedir(), "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop.info") });
    } catch (error) { throw new Error(error instanceof Error && error.message.startsWith("未找到") ? error.message : "无法读取 WorkBuddy 模型目录，请确认已登录 WorkBuddy 并刷新模型列表"); }
  });
  trpcIpc.handle("pinduoduo-drama:script-ai:workbuddy:import", async (_event, id: unknown) => {
    const model = (await workbuddyModels()).find(model => model.id === z.string().parse(id));
    if (!model) throw new Error("未找到选中的 WorkBuddy 自定义模型，请重新加载列表");
    return save({ ...publicConfig(), source: "custom", model: model.id, baseUrl: model.url, api: "openai-completions", apiKey: model.apiKey, clearApiKey: true });
  });
  trpcIpc.handle("pinduoduo-drama:script-ai:run", async (_event, input: unknown) => {
    if (active) throw new Error("已有模型调用正在进行，请稍后重试");
    const request = requestSchema.parse(input);
    const controller = new AbortController();
    active = controller;
    try {
      const directories = request.action === "test" ? undefined : getDirectories();
      return await runScriptAi({ ...modelConfig(), filesystem: directories ? {
        readOnlyDirectories: [directories.materialRoot], writableDirectories: [directories.outputRoot],
      } : undefined }, request, controller.signal);
    }
    finally { if (active === controller) active = undefined; }
  });
  trpcIpc.handle("pinduoduo-drama:script-ai:review:templates", () => PINDUODUO_REVIEW_TEMPLATES);
  trpcIpc.handle("pinduoduo-drama:script-ai:review:state", () => reviewState);
  trpcIpc.handle("pinduoduo-drama:script-ai:review:start", (_event, input: unknown) => {
    if (active) throw new Error("已有 AI 任务正在运行，请等待结束或先取消");
    const request = z.object({ url: z.string().trim().url().max(12000), instructions: z.string().max(12000).optional() }).parse(input);
    const ai = modelConfig();
    const config = configSchema.parse(publicConfig());
    const outputRoot = getDirectories().outputRoot;
    if (!outputRoot || !path.isAbsolute(outputRoot)) throw new Error("请先在文件存储中设置运行数据目录");
    const controller = new AbortController(); active = controller;
    reviewState = { id: randomUUID(), status: "running", startedAt: Date.now(), steps: [] }; publishReview();
    void reviewPinduoduoDramaVideo({ ...request, promptTemplate: config.reviewPrompt }, { outputRoot, ai, signal: controller.signal,
      transcribe: transcribeJianyingVideo,
      onStep: step => {
        reviewState = { ...reviewState, steps: [...reviewState.steps.filter(item => item.id !== step.id), step] };
        publishReview();
      },
    }).then(result => {
      reviewState = { ...reviewState, status: "completed", result }; publishReview();
    }).catch(error => {
      reviewState = { ...reviewState, status: controller.signal.aborted ? "cancelled" : "failed", error: controller.signal.aborted ? "任务已取消，已生成的证据文件仍保留" : error instanceof Error ? error.message : String(error), steps: reviewState.steps.map(step => step.status === "running" ? { ...step, status: "failed" as const, detail: controller.signal.aborted ? "已取消" : "任务中断" } : step) };
      publishReview();
    }).finally(() => { if (active === controller) active = undefined; });
    return reviewState;
  });
  trpcIpc.handle("pinduoduo-drama:script-ai:review:open-output", async () => {
    if (!reviewState.result) throw new Error("暂无分析结果");
    const error = await shell.openPath(reviewState.result.directory);
    if (error) throw new Error("无法打开输出目录");
  });
  trpcIpc.handle("pinduoduo-drama:script-ai:review:open-evidence", async (_event, id: unknown) => {
    const evidence = reviewState.result?.evidence.find(item => item.id === z.string().parse(id));
    if (!evidence) throw new Error("未找到该证据图");
    const error = await shell.openPath(evidence.file);
    if (error) throw new Error("无法打开证据图");
  });
  trpcIpc.handle("pinduoduo-drama:script-ai:cancel", () => { active?.abort(); });
}
