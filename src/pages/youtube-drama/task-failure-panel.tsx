import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/notifications";
import { youtubeFailureEvidence, youtubeFailureObservation, youtubeSafeDiagnostic, youtubeTaskFailure } from "@/platforms/youtube-drama/task-failure";
import type { YoutubeTask } from "@/platforms/youtube-drama/service";
import { youtubeStageLabels } from "./task-progress";

export function YoutubeTaskFailurePanel({ task, compact = false }: { task: YoutubeTask; compact?: boolean }) {
  const failure = youtubeTaskFailure(task);
  if (!failure) return null;
  const detail = youtubeSafeDiagnostic(failure.detail || youtubeFailureEvidence(task.logs));
  const observation = youtubeFailureObservation({...failure, detail});
  const logs = youtubeSafeDiagnostic((task.logs ?? "").split("开始 / 恢复任务").pop()?.trim() ?? "").slice(-16000);
  const failureStage = failure.stage ?? task.progress?.stage;
  const stage = failureStage ? youtubeStageLabels[failureStage] ?? failureStage : "未记录";
  const report = youtubeSafeDiagnostic([
    `任务：${task.payload.resourceName}`, `任务编号：${task.id}`, `失败步骤：${stage}`,
    `${failure.title}（${failure.code}）`, `实际发生：${observation}`,
    `说明：${failure.reason}`, `处理建议：${failure.action}`,
    failure.exitCode !== undefined ? `退出代码：${failure.exitCode}` : "",
    `原始错误：\n${detail || "未记录"}`, logs ? `本次执行记录（末尾）：\n${logs}` : "",
  ].filter(Boolean).join("\n"));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(report);
      toast.success("诊断信息已复制");
    } catch {
      toast.error("复制失败，请展开原始错误后手动选择并复制");
    }
  };
  return (
    <section aria-label="失败原因" className="min-w-0 shrink-0 space-y-3 text-sm leading-6 [overflow-wrap:anywhere]">
      <div className="rounded-md bg-[var(--youtube-error-bg)] p-3">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="font-medium text-destructive">{failure.title}</h3>
          <span className="text-xs text-foreground">失败步骤：{stage}</span>
        </div>
        <p className="mt-2 whitespace-pre-wrap">{observation}</p>
      </div>
      <div className="space-y-1">
        <h4 className="font-medium">{compact ? "处理建议" : "原因与处理建议"}</h4>
        {!compact && <p>{failure.reason}</p>}
        <p>{failure.action}</p>
      </div>
      {!compact && (
        <>
          <details className="group border-t pt-3 text-xs" open={!detail}>
            <summary className="cursor-pointer rounded-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">原始错误与技术信息</summary>
            <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
              <dt className="text-muted-foreground">错误类型</dt><dd>{failure.code}</dd>
              {failure.exitCode !== undefined && <><dt className="text-muted-foreground">退出代码</dt><dd>{failure.exitCode}（程序退出状态，不代表具体原因）</dd></>}
            </dl>
            <pre className="mt-3 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted p-3 font-mono leading-5 [overflow-wrap:anywhere]">{detail || "未记录原始错误；目前无法确认具体原因。"}</pre>
          </details>
          <details className="border-t pt-3 text-xs">
            <summary className="cursor-pointer rounded-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">本次执行记录</summary>
            <p className="mt-2 text-muted-foreground">仅展示本次执行的末尾记录，用于核对失败前后的步骤。</p>
            <pre className="mt-2 max-h-72 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted p-3 font-mono leading-5 [overflow-wrap:anywhere]">{logs || "本次没有保存执行记录。"}</pre>
          </details>
          <Button size="sm" variant="outline" onClick={() => void copy()}>复制诊断信息</Button>
        </>
      )}
    </section>
  );
}
