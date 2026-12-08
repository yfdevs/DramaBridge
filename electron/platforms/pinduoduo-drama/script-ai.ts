import { createAutomationLogger, formatDateKey } from "@dramabridge/automation-logging";
import { app, dialog, safeStorage, shell } from "electron";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { VisitRepairVideo } from "./repair";
import { allocateRepairAssets, assetVersion, checkedRepairRun, publishRepairAnalysis } from "./repair-assets";
import { resolveRepairReport, canEditRepair, editRepairRecordVideo } from "./repair-editor";
import { canClaimRepair, processRepairQueue, RepairVideoError, type RepairQueueState } from "./repair-queue";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { runScriptAi, normalizeBaseUrl, createWorkbuddyFetch, type ScriptAiConfig } from "@dramabridge/drama-script-ai";
import { emitIpcEvent, trpcIpc } from "../../ipc/registry";
import { createValidatedStore } from "../../core/config-store";
import { repairReplayToken, createEvidenceReplay, RepairPlaybackUnavailable, reviewPinduoduoDramaVideo, PINDUODUO_REVIEW_TEMPLATES, type PinduoduoReviewState, type RepairTool } from "@dramabridge/pinduoduo-drama-automation";
import { transcribeJianyingVideo } from "../jianying/transcription";
import { readWorkbuddyCatalog } from "./workbuddy-catalog";
import { getPinduoduoRepairTable, getRepairRuleTable } from "./repair-folio";
import { repairRows, upsertRepairVideos } from "./repair-table";
import { buildRepairInstructions } from "./repair-rules";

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

function repairVideoUrl(raw?: string) {
  let url: URL;
  try { url = new URL(raw || ""); } catch { throw new RepairVideoError("视频链接缺失或无效，请重新采集"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !/(^|\.)(pddpic\.com|pddugc\.com)$/.test(url.hostname)) throw new RepairVideoError("请重新采集有效的拼多多视频地址");
  url.protocol = "https:";
  return url.href;
}

export function registerPinduoduoScriptAiHandlers(getDirectories: () => { materialRoot: string; outputRoot: string },
  refreshPlayback: (fields: Record<string, string>, signal: AbortSignal) => Promise<string>,
  discover: (ids: string[], signal: AbortSignal, visit: (video: Parameters<VisitRepairVideo>[0], refresh: () => Promise<string>, account: string) => Promise<boolean>, progress: (message: string) => void) => Promise<void>,
  repairTools: (task: { videoId: string; outputRoot: string }) => RepairTool[] = () => []) {
  async function freshUrl(fields: Record<string, string>, signal: AbortSignal) {
    const url = repairVideoUrl(await refreshPlayback(fields, signal));
    const table = await getPinduoduoRepairTable();
    for (let attempt = 0; attempt < 4; attempt++) {
      signal.throwIfAborted();
      const snapshot = await table.read();
      const row = repairRows(snapshot).find(record => record.fields["视频ID"] === fields["视频ID"]);
      if (!row) throw new Error("刷新地址时记录已移除");
      if (row.fields["视频链接"] === url) return url;
      if (row.fields["视频链接"] !== fields["视频链接"]) throw new Error("视频地址已被其他操作更新，请重试");
      const result = await table.client.updateRecords(table.worksheetId, [{ rowNumber: row.number, values: { 视频链接: url } }],
        { expectedWorksheetRevision: snapshot.revision });
      if (!result.conflicts.length) return url;
    }
    throw new Error("Folio 正在被编辑，刷新地址失败，请重试");
  }
  const store = createValidatedStore({ name: "pinduoduo-drama-script-ai", defaults: {
    source: "workbuddy", model: "minimax-m3.1-flash", baseUrl: "", api: "openai-completions", maxTokens: 4096, timeoutMs: 50000, encryptedApiKey: "", reviewPrompt: String(PINDUODUO_REVIEW_TEMPLATES[0].prompt),
  } });
  let active: AbortController | undefined;
  let reviewState: PinduoduoReviewState = { status: "idle", steps: [] };
  const publishReview = () => emitIpcEvent("pinduoduo-drama:script-ai:review:changed", reviewState);
  const modelConfig = (builtinModel?: string): ScriptAiConfig => {
    const config = configSchema.parse({ ...publicConfig(), ...(builtinModel ? { source: "workbuddy", model: builtinModel } : {}) });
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
  const startReview = (request: { url: string; instructions?: string }, repairKey?: string, localVideo?: string, workRoot?: string) => {
    if (active) throw new Error("已有 AI 任务正在运行，请等待结束或先取消");
    if (repairKey && store.get("source") !== "workbuddy") throw new Error("请在视频分析的模型设置中选择并保存 WorkBuddy 内置模型");
    const ai = modelConfig();
    const config = configSchema.parse(publicConfig());
    const outputRoot = getDirectories().outputRoot;
    if (!outputRoot || !path.isAbsolute(outputRoot)) throw new Error("请先在文件存储中设置运行数据目录");
    const controller = new AbortController(); active = controller;
    reviewState = { id: randomUUID(), status: "running", startedAt: Date.now(), steps: [] }; publishReview();
    void reviewPinduoduoDramaVideo({ ...request, promptTemplate: repairKey ? undefined : config.reviewPrompt }, {
      dedicatedOutput: !!workRoot, outputRoot: workRoot ?? outputRoot, ai, signal: controller.signal,
      evidenceOnly: !!repairKey,
      localVideo,
      transcribe: transcribeJianyingVideo,
      onStep: step => {
        reviewState = { ...reviewState, steps: [...reviewState.steps.filter(item => item.id !== step.id), step] };
        publishReview();
      },
    }).then(async result => {
      if (workRoot) await publishRepairAnalysis(result.directory);
      reviewState = { ...reviewState, status: "completed", result }; publishReview();
    }).catch(error => {
      reviewState = { ...reviewState, status: controller.signal.aborted ? "cancelled" : "failed", error: controller.signal.aborted ? "任务已取消，已生成的证据文件仍保留" : error instanceof Error ? error.message : String(error), steps: reviewState.steps.map(step => step.status === "running" ? { ...step, status: "failed" as const, detail: controller.signal.aborted ? "已取消" : "任务中断" } : step) };
      publishReview();
    }).finally(() => { if (active === controller) active = undefined; });
    return reviewState;
  };
  trpcIpc.handle("pinduoduo-drama:script-ai:review:start", (_event, input: unknown) =>
    startReview(z.object({ url: z.string().trim().url().max(12000), instructions: z.string().max(12000).optional() }).parse(input)));
  trpcIpc.handle("pinduoduo-drama:repair:analyze", async (_event, input: unknown) => {
    const { key, local } = z.object({ key: z.string().regex(/^\d+$/), local: z.boolean() }).parse(input);
    const table = await getPinduoduoRepairTable();
    const record = repairRows(await table.read()).find(row => row.fields["视频ID"] === key);
    if (!record) throw new Error("未找到此视频，请核对改剧表");
    let localVideo: string | undefined;
    let reviewUrl: string;
    if (local) {
      const picked = await dialog.showOpenDialog({ title: `选择原片 · ${record.fields["视频标题"] || key}`, properties: ["openFile"], filters: [{ name: "视频", extensions: ["mp4", "mov", "mkv", "webm"] }] });
      if (picked.canceled || !picked.filePaths[0]) return null;
      localVideo = picked.filePaths[0];
      reviewUrl = pathToFileURL(localVideo).href;
    } else {
      if (active) throw new Error("已有 AI 任务正在运行");
      const controller = new AbortController();
      active = controller;
      try { reviewUrl = await freshUrl(record.fields, controller.signal); }
      finally { if (active === controller) active = undefined; }
    }
    const rules = await (await getRepairRuleTable()).read();
    const instructions = buildRepairInstructions(rules, record.fields);
    const root = getDirectories().outputRoot;
    if (!path.isAbsolute(root)) throw new Error("请先设置运行数据目录");
    startReview({ url: reviewUrl, instructions }, key, localVideo, await allocateRepairAssets(root, record.fields));
    return { reviewUrl };
  });
  trpcIpc.handle("pinduoduo-drama:script-ai:review:open-output", async () => {
    if (!reviewState.result) throw new Error("暂无分析结果");
    const error = await shell.openPath(assetVersion(reviewState.result.directory) ?? reviewState.result.directory);
    if (error) throw new Error("无法打开输出目录");
  });
  trpcIpc.handle("pinduoduo-drama:script-ai:review:open-evidence", async (_event, id: unknown) => {
    const evidence = reviewState.result?.evidence.find(item => item.id === z.string().parse(id));
    if (!evidence) throw new Error("未找到该证据图");
    const error = await shell.openPath(evidence.file);
    if (error) throw new Error("无法打开证据图");
  });
  trpcIpc.handle("pinduoduo-drama:repair:edit-video", async (_event, input: unknown) => {
    const key = z.string().regex(/^\d+$/).parse(input);
    if (active) throw new Error("已有 AI 任务正在运行");
    const ai = modelConfig();
    if (ai.source !== "workbuddy") throw new Error("请先选择 WorkBuddy 内置模型");
    const controller = new AbortController();
    active = controller;
    ai.tools = repairTools({ videoId: key, outputRoot: getDirectories().outputRoot });
    try {
      if (!await editRepairRecordVideo(await getPinduoduoRepairTable(), key, getDirectories().outputRoot, ai, controller.signal))
        throw new Error("此集已被领取或不在待修改状态");
    } finally { if (active === controller) active = undefined; }
  });
  trpcIpc.handle("pinduoduo-drama:repair:open-assets", async (_event, input: unknown) => {
    const key = z.string().regex(/^\d+$/).parse(input);
    const row = repairRows(await (await getPinduoduoRepairTable()).read()).find(item => item.fields["视频ID"] === key);
    if (!row) throw new Error("记录不存在");
    const run = path.dirname(await resolveRepairReport(row.fields, getDirectories().outputRoot, key));
    const error = await shell.openPath(assetVersion(run) ?? run);
    if (error) throw new Error(error);
  });
  trpcIpc.handle("pinduoduo-drama:repair:trace", async (_event, input: unknown) => {
    const key = z.string().regex(/^\d+$/).parse(input);
    const row = repairRows(await (await getPinduoduoRepairTable()).read()).find(item => item.fields["视频ID"] === key);
    if (!row) throw new Error("记录不存在，请刷新");
    const dir = path.dirname(await resolveRepairReport(row.fields, getDirectories().outputRoot, key));
    const sections: string[] = [];
    for (const name of ["本次分析规则.txt", "observations.txt", "执行日志.txt"]) {
      try {
        const file = await realpath(path.join(dir, name));
        if (path.dirname(file) !== dir) throw new Error("日志位置不属于该次分析");
        sections.push(name + "\n" + await readFile(file, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (name === "执行日志.txt") sections.push("该次运行没有保存完整提示词和工具调用日志。");
      }
    }
    if (row.fields["处理备注"]) sections.push("处理备注\n" + row.fields["处理备注"]);
    return sections.join("\n\n");
  });
  trpcIpc.handle("pinduoduo-drama:repair:report", async (_event, input: unknown) => {
    const key = z.string().regex(/^\d+$/).parse(input);
    const row = repairRows(await (await getPinduoduoRepairTable()).read()).find(item => item.fields["视频ID"] === key);
    if (!row) throw new Error("记录不存在，请刷新");
    return readFile(await resolveRepairReport(row.fields, getDirectories().outputRoot, key), "utf8");
  });
  trpcIpc.handle("pinduoduo-drama:repair:replay", async (_event, input: unknown) => {
    const { run, seconds, key } = z.object({ run: z.string().regex(/^(?:video-review-[a-f0-9-]{36}|analysis-[0-9a-f]{24})$/), seconds: z.number().finite().min(0).max(1200), key: z.string().regex(/^\d+$/).optional() }).parse(input);
    let directory: string;
    if (key) {
      const root = getDirectories().outputRoot;
      const row = repairRows(await (await getPinduoduoRepairTable()).read()).find(item => item.fields["视频ID"] === key);
      const paths = [...(row?.fields["分析与修改方案"] || "").matchAll(/^分析报告：[ \t]*(.+)$/gm)].map(match => path.dirname(match[1]!.trim()));
      directory = await checkedRepairRun(root, key, paths.reverse().find(dir => repairReplayToken(dir) === run) ?? path.join(root, "改剧分析", key, run));
    } else {
      const current = reviewState.result;
      if (!current || repairReplayToken(current.directory) !== run) throw new Error("请重新打开此集报告");
      directory = current.directory;
    }
    const error = await shell.openPath(await createEvidenceReplay(directory, seconds, AbortSignal.timeout(60000)));
    if (error) throw new Error(error);
  });
  let queue: RepairQueueState = { running: false, message: "", completed: 0, failed: 0 };
  let queueController: AbortController | undefined;
  trpcIpc.handle("pinduoduo-drama:repair:queue-state", () => queue);
  trpcIpc.handle("pinduoduo-drama:repair:queue-stop", () => {
    if (queueController) { queue.message = "正在停止改剧"; queueController.abort(); }
    return queue;
  });
  trpcIpc.handle("pinduoduo-drama:repair:queue-start", (_event, input: unknown) => {
    const { once, accountIds, model } = z.object({ model: z.string().trim().min(1).max(200).optional(), accountIds: z.array(z.string().min(1)), once: z.boolean().default(false) }).parse(input ?? {});
    if (!accountIds.length) throw new Error("请先勾选改剧账号");
    if (queueController) return queue;
    if (active) throw new Error("已有 AI 任务正在运行");
    const ai = modelConfig(model);
    if (ai.source !== "workbuddy") throw new Error("请先在视频分析中选择并保存 WorkBuddy 内置模型");
    const { outputRoot } = getDirectories();
    if (!path.isAbsolute(outputRoot)) throw new Error("请先设置运行数据目录");
    const controller = new AbortController();
    active = queueController = controller;
    queue = { running: true, accountIds, model: ai.model, once, message: "正在读取改剧表", completed: 0, failed: 0 };
    const logger = createAutomationLogger({ platform: "pinduoduo-drama", scope: "repair", logFilePath: path.join(path.dirname(outputRoot), "logs", `app-${formatDateKey()}.json`) });
    logger.info("启动改剧分析", { once });
    const run = async () => {
      const table = await getPinduoduoRepairTable();
      const rules = await getRepairRuleTable();
      do {
        const known = new Map(repairRows(await table.read()).map(row => [row.fields["视频ID"], row.fields]));
        await discover(accountIds, controller.signal, async (work, refresh, account) => {
          controller.signal.throwIfAborted();
          const old = known.get(work.feedId);
          if (old && !canEditRepair(old) && !canClaimRepair(old)) return false;
          const taskAi = { ...ai, tools: repairTools({ videoId: work.feedId, outputRoot }) };
          const task: NonNullable<RepairQueueState["task"]> = { account, resumeEdit: !!old && canEditRepair(old), key: work.feedId, title: work.desc || work.feedId, model: ai.model, events: [] };
          queue.task = task;
          const record = (title: string, status: typeof task.events[number]["status"], detail?: string, stage?: typeof task.events[number]["stage"]) => {
            task.events.push({ stage, time: Date.now(), title, status, detail: detail?.replace(/https?:\/\/\S+/gi, "[链接]").slice(0, 800) });
            if (task.events.length > 200) task.events.shift();
          };
          const edit = async () => {
            record("本地剪辑", "running", undefined, "edit");
            queue.message = (work.desc || work.feedId) + " · WorkBuddy 正在本地剪辑";
            const edited = await editRepairRecordVideo(table, work.feedId, outputRoot, { ...taskAi, onTrace: async (title, detail) => { record(title, "completed", detail, "edit"); }, onEvent: event => {
              if (event.type !== "text") record(event.name || "剪辑工具", event.type === "tool-start" ? "running" : event.isError ? "warning" : "completed", event.text, "edit");
              if (event.type === "tool-start" || event.type === "tool-end") logger.info("本地剪辑工具", {
                videoId: work.feedId, tool: event.name, event: event.type, isError: event.isError,
              });
            } }, controller.signal, (status, note) => record(status, status === "待人工复核" ? "warning" : "completed", note, "save"));
            return edited;
          };
          if (old && canEditRepair(old)) {
            const edited = await edit();
            if (edited) known.set(work.feedId, { 处理状态: "已处理" });
            return once && edited;
          }
          if (old && !canClaimRepair(old)) return false;
          await upsertRepairVideos(table, [work]);
          let committed = false;
          await processRepairQueue(table, controller.signal, queue, async fields => {
            const key = fields["视频ID"]!;
            record("已领取视频", "running", key, "source");
            logger.info("已领取改剧视频", { videoId: key, title: fields["视频标题"], episode: fields["第几集"] });
            const resolveUrl = async () => {
              try { return repairVideoUrl(await refresh()); }
              catch (error) {
                if (error instanceof RepairPlaybackUnavailable) throw new RepairVideoError(error.message);
                throw error;
              }
            };
            let url = work.mediaUrl ? repairVideoUrl(work.mediaUrl) : await resolveUrl();
            const instructions = buildRepairInstructions(await rules.read(), fields);
            record("本集问题类型与规则", "completed", instructions, "source");
            let phase = "";
            for (let attempt = 0; ; attempt++) try {
              const result = await reviewPinduoduoDramaVideo({ url, instructions }, {
                dedicatedOutput: true, outputRoot: await allocateRepairAssets(outputRoot, fields), ai: { ...taskAi, onTrace: async (title, detail) => { record(title, "completed", detail, phase === "report" ? "report" : "analysis"); } }, signal: controller.signal,
                evidenceOnly: true, transcribe: transcribeJianyingVideo,
                onStep: step => {
                  const stage = step.id === "report" ? "report" :
                    ["source", "download", "inspect"].includes(step.id) ? "source" : "analysis";
                  record(step.title, step.status, step.detail, stage);
                  const level = step.status === "failed" ? "error" : step.status === "warning" ? "warn" : "info";
                  logger[level](step.title, { videoId: key, stage: step.id, status: step.status, elapsedMs: step.elapsedMs, ...(step.detail && (level === "error" || level === "warn") ? { detail: step.detail.replace(/https?:\/\/\S+/gi, "[链接]").slice(0, 500) } : {}) });
                  if (step.status === "running") { phase = step.id; queue.message = (fields["视频标题"] || key) + " · " + step.title; } },
              });
              await publishRepairAnalysis(result.directory);
              task.report = result.report;
              return result.reportPath;
            } catch (error) {
              if (!controller.signal.aborted && phase === "download" && /HTTP (401|403)\b/.test(error instanceof Error ? error.message : "")) {
                if (attempt === 0) {
                  logger.warn("作品地址失效，刷新后重试一次", { videoId: key });
                  url = await resolveUrl();
                  continue;
                }
                throw new Error("拼多多拒绝读取视频，请刷新该集播放链接或使用原片；已暂停队列。");
              }
              if (!controller.signal.aborted && ["download", "inspect", "sample", "source"].includes(phase)) throw new RepairVideoError(error instanceof Error ? error.message : String(error));
              throw error;
            }
          }, { once: true, key: work.feedId, onCommit: (videoId, outcome) => {
            record("队列回写", outcome.error ? "failed" : "completed", outcome.error || outcome.status, outcome.error ? task.events[task.events.length - 1]?.stage : undefined);
            committed = true;
            known.set(videoId, { 处理状态: outcome.status });
            logger.info("改剧表已回写", { videoId, ...outcome });
          } });
          if (committed && known.get(work.feedId)?.["处理状态"] === "待修改") {
            await edit();
            known.set(work.feedId, { 处理状态: "已处理" });
          }
          return once && committed;
        }, message => { queue.message = message; });
        if (once) return;
        queue.message = "本轮已完成，等待新作品";
        await delay(60000, undefined, { signal: controller.signal });
      } while (!controller.signal.aborted);
    };
    void run().then(() => { queue.message = queue.task ? "本轮改剧结束" : "没有待处理的视频"; }).catch(error => {
      if (!controller.signal.aborted) {
        const events = queue.task?.events;
        events?.push({ stage: events[events.length - 1]?.stage, time: Date.now(), title: "队列暂停", status: "failed", detail: error instanceof Error ? error.message : String(error) });
      }
      queue.message = controller.signal.aborted ? "已停止改剧" : `改剧已停止：${error instanceof Error ? error.message : String(error)}`;
    }).finally(() => { logger.info(queue.message, { completed: queue.completed, failed: queue.failed }); queue.running = false; active = queueController = undefined; });
    return queue;
  });
  trpcIpc.handle("pinduoduo-drama:script-ai:cancel", () => { active?.abort(); });
}
