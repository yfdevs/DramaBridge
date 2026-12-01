import type { PinduoduoReviewState, PinduoduoVideoReviewInput } from "@dramabridge/pinduoduo-drama-automation";
export type { PinduoduoReviewState, PinduoduoReviewStep, PinduoduoReviewEvidence, PinduoduoVideoReviewResult } from "@dramabridge/pinduoduo-drama-automation";
import type { ScriptAiApi, ScriptAiRequest, ScriptAiResult } from "@dramabridge/drama-script-ai";

export type PinduoduoScriptAiConfig = {
  source: "workbuddy" | "custom";
  reviewPrompt: string;
  model: string; baseUrl: string; api: ScriptAiApi; maxTokens: number; timeoutMs: number; hasApiKey: boolean;
};
export type WorkbuddyBuiltinModel = { id: string; name: string; credits: string; description: string; selectable: boolean; promotion: string; promotionDescription: string };
async function invoke<T>(channel: string, input?: unknown): Promise<T> {
  if (!window.ipcRenderer) throw new Error("请在桌面应用中使用 AI 改剧");
  return await window.ipcRenderer.invoke(`pinduoduo-drama:script-ai:${channel}`, input) as T;
}
export const pinduoduoScriptAiService = {
  getConfig: () => invoke<PinduoduoScriptAiConfig>("config:get"),
  saveConfig: (config: PinduoduoScriptAiConfig & { apiKey?: string; clearApiKey?: boolean }) => invoke<PinduoduoScriptAiConfig>("config:save", config),
  listWorkbuddyModels: () => invoke<Array<{ id: string; name: string }>>("workbuddy:list"),
  listWorkbuddyBuiltins: () => invoke<{ models: WorkbuddyBuiltinModel[]; syncedAt: number }>("workbuddy:builtins"),
  importWorkbuddyModel: (id: string) => invoke<PinduoduoScriptAiConfig>("workbuddy:import", id),
  run: (request: ScriptAiRequest) => invoke<ScriptAiResult>("run", request),
  reviewTemplates: () => invoke<Array<{ id: string; name: string; prompt: string }>>("review:templates"),
  reviewState: () => invoke<PinduoduoReviewState>("review:state"),
  startReview: (input: Pick<PinduoduoVideoReviewInput, "url" | "instructions">) => invoke<PinduoduoReviewState>("review:start", input),
  openReviewOutput: () => invoke<void>("review:open-output"),
  openReviewEvidence: (id: string) => invoke<void>("review:open-evidence", id),
  subscribeReview: (callback: (state: PinduoduoReviewState) => void) => {
    if (!window.ipcRenderer) return () => {};
    const listener = (_event: unknown, state: PinduoduoReviewState) => callback(state);
    window.ipcRenderer.on("pinduoduo-drama:script-ai:review:changed", listener);
    return () => { window.ipcRenderer.off("pinduoduo-drama:script-ai:review:changed", listener); };
  },
  cancel: () => invoke<void>("cancel"),
};
