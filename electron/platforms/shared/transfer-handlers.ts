import { createValidatedStore } from "../../core/config-store";
import { emitIpcEvent, trpcIpc } from "../../ipc";
import type { FeishuTaskTransfer } from "../../integrations/feishu/task-runner";
import { configuredRpaBackend } from "./configured-rpa-backend";
import { registerRpaTaskFiles } from "./rpa-task-files";
import { TransferRunner, type TransferCheckpoint, type RecoverVersionCovers } from "./transfer-runner";

export function registerTransferTaskHandlers(options: { platform: string; channel: string; readConfig(): { pollSeconds: string }; transfer: FeishuTaskTransfer; recoverVersionCovers?: RecoverVersionCovers }) {
  let runner: TransferRunner | undefined;
  let stopping: Promise<void> | undefined;
  const store = createValidatedStore<{ checkpoint: TransferCheckpoint | null }>({ name: `${options.platform}-transfer-reports`, defaults: { checkpoint: null } });
  const workspace = () => runner?.status() ?? { running: false, stopping: false, phase: "idle", message: "点击开始，自动检查待处理任务", completed: 0, failed: 0 };
  const stop = async () => { stopping ??= (async () => { await runner?.stop(); })(); try { await stopping; } finally { stopping = undefined; } };
  trpcIpc.handle(`${options.channel}:workspace`, workspace);
  trpcIpc.handle(`${options.channel}:start`, () => {
    if (stopping) throw new Error("正在停止，请等待当前剧目完成");
    if (runner?.status().running) return workspace();
    runner = new TransferRunner({ ...options, backend: configuredRpaBackend(), pollSeconds: Math.max(10, Number(options.readConfig().pollSeconds) || 30),
      journal: { load: () => store.get("checkpoint") ?? undefined, save: checkpoint => store.set("checkpoint", checkpoint ?? null) },
      changed: () => emitIpcEvent(`${options.channel}:changed`) });
    runner.start(); return workspace();
  });
  trpcIpc.handle(`${options.channel}:pause`, async () => { await stop(); return workspace(); });
  registerRpaTaskFiles(options.channel, configuredRpaBackend, "/dramaAiRpa/transfer/task", options.platform);
  trpcIpc.handle(`${options.channel}:page`, (_event, filter: object = {}) => configuredRpaBackend().request("/dramaAiRpa/transfer/task/page", { ...filter, platform: options.platform }));
  trpcIpc.handle(`${options.channel}:update-status`, (_event, input: unknown) => configuredRpaBackend().request("/dramaAiRpa/transfer/task/updateStatus", input));
  return { stop, close: stop };
}
