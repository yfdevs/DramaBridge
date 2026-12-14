import { useState } from "react";
import { toast } from "@/components/ui/notifications";
import type { TaskSweepResult } from "@dramabridge/automation-logging";
import { Button } from "@/components/ui/button";

export function ManualTaskCleanupButton({ onCleanup, onComplete, disabled }: {
  onCleanup: () => Promise<TaskSweepResult>;
  onComplete: () => Promise<unknown>;
  disabled?: boolean;
}) {
  const [processing, setProcessing] = useState(false);
  const cleanup = async () => {
    if (processing) return;
    setProcessing(true);
    try {
      const result = await onCleanup();
      if (result.busy) {
        toast.info("任务清理正在进行，请稍后再试");
        return;
      }
      const message = [
        result.reset && `已重置 ${result.reset} 个任务`,
        result.succeeded && `已补报成功 ${result.succeeded} 个`,
        result.released && `已解除 ${result.released} 条旧领取记录`,
        result.errors && `${result.errors} 项待重试`,
      ].filter(Boolean).join("，");
      if (result.errors) toast.warning(message);
      else toast.success(message || "暂无需要清理的超时任务");
      await onComplete();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally { setProcessing(false); }
  };
  return (
    <Button size="sm" variant="outline" disabled={disabled || processing} aria-busy={processing}
      title="检查该平台全部账号和电脑领取的任务，将连续4小时无进展的任务重置为待领取"
      onClick={() => void cleanup()}>
      {processing ? "正在清理…" : "清理超时任务"}
    </Button>
  );
}
