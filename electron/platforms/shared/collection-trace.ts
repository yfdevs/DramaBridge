import { randomUUID } from "node:crypto";
import type { logMain } from "../../main-logger";

export function collectionAccountHint(id?: string) {
  return id && id.length > 4 ? "***" + id.slice(-4) : "***";
}

// Browser errors can contain URLs, request headers, file paths and multi-line call logs.
export function collectionErrorMessage(error: unknown) {
  if (error instanceof Error && error.name === "ZodError") return "平台响应字段或类型异常";
  return (error instanceof Error ? error.message : String(error)).slice(0, 1500).split(/[\r\n]/)[0]
    .replace(/(?:https?|file|wss?):\/\/\S+/gi, "[地址]")
    .replace(/(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|var|tmp)\/).*/i, "[路径]")
    .replace(/(?:cookie|authorization|bearer|password|passwd|token|secret|session|api[_-]?key|验证码|密码|密钥|签名|file_data).*/i, "[敏感信息]")
    .replace(/\S+@\S+/g, "[邮箱]").replace(/1[3-9]\d{9}/g, "[手机号]").slice(0, 400);
}

export type CollectionTrace = ReturnType<typeof createCollectionTrace>;

export function createCollectionTrace(
  label: string, id: string, trigger: "手动" | "定时" | "导出",
  setProgress: (label?: string) => void, write: typeof logMain,
) {
  const context = { runId: randomUUID(), accountHint: collectionAccountHint(id), trigger };
  const started = Date.now();
  let stage = "排队中…";
  let stageStart = started;
  let slow: NodeJS.Timeout | undefined;
  function record(level: "info" | "warn" | "error", event: string, fields?: object) {
    const now = Date.now();
    write(level, label + "采集" + event, {
      ...fields, ...context, stage, stageMs: now - stageStart, elapsedMs: now - started,
    }, "collection");
  }
  function progress(next: string) {
    if (slow && next === stage) return;
    clearTimeout(slow);
    const now = Date.now();
    const previous = slow ? { previousStage: stage, previousStageMs: now - stageStart } : undefined;
    stage = next;
    stageStart = now;
    record("info", previous ? "进入步骤" : "开始", previous);
    setProgress(stage);
    // A delayed receipt is not a rejection. Never replay a write on the timer.
    slow = setTimeout(() => {
      record(stage === "待登录" || stage === "待验证" ? "info" : "warn", "步骤已等待 60 秒");
    }, 60_000).unref();
  }
  return {
    runId: context.runId,
    get stage() { return stage; },
    progress,
    note: (event: string, fields?: object) => record("info", event, fields),
    warn: (event: string, fields?: object) => record("warn", event, fields),
    fail: (error: unknown) => record("error", "失败", { message: collectionErrorMessage(error) }),
    dispose() {
      clearTimeout(slow);
      setProgress();
    },
  };
}
