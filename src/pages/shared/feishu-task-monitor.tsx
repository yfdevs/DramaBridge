import { StateView } from "@/components/ui/state-view";
import { managementContentClass } from "@/pages/shared/management-layout";
import { ManagementListSkeleton } from "@/pages/shared/management-skeleton";
import { useNotification } from "@/hooks/use-notification";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { StatusTag } from "@/components/ui/status-tag";
import { TransferTaskProgress } from "./transfer-task-progress";
import { WorkspaceActions } from "@/components/workspace-toolbar";
import type { FeishuTaskService } from "@/platforms/feishu/task-service";
import type { FeishuRunnerState } from "@/platforms/feishu/task-types";

export function FeishuTaskCard({ state }: { state: FeishuRunnerState }) {
  const task = state.current;
  if (!task) {
    const variant = state.phase === "error" ? "error"
      : state.running ? "pending"
      : state.completed > 0 && !state.failed ? "success"
      : "empty";
    const titles = { error: "任务处理异常", pending: "等待新任务", success: "已处理完当前任务", empty: "暂无处理中的任务" };
    return <StateView variant={variant} title={titles[variant]} description={state.message || undefined} />;
  }

  const failed = task.state === "failed";
  const writebackDone = task.state === "completed" && task.message === "转存已完成";
  const progress = task.progress;
  const linkReady = task.state === "completed";
  const stepFailed = failed || (linkReady && !writebackDone && state.phase === "error");
  const processing =
    !stepFailed && (state.phase === "writing" || (state.running && state.phase === "processing"));
  const completedSteps = writebackDone ? 4
    : linkReady || (!failed && state.phase === "writing") ? 3
    : progress?.stage.includes("生成分享链接") ? 2
    : progress || ["downloading", "uploading", "processing"].includes(task.state) ? 1 : 0;
  const phase = stepFailed
    ? "失败"
    : state.stopping
      ? "正在停止"
      : writebackDone
        ? "已完成"
        : processing
          ? state.phase === "writing" ? "保存中" : "处理中"
          : "已暂停";
  const detail = failed
    ? task.message
    : stepFailed
      ? state.error || state.message
      : writebackDone
        ? "转存已完成"
        : state.phase === "writing"
          ? state.message
          : progress
            ? progress.stage
            : task.message;

  return (
    <section aria-label="当前剧目进度" className="min-w-0 rounded-xl border border-border bg-card p-4 sm:p-5">
      <TransferTaskProgress
        key={`${task.id}:${task.createdAt}`}
        task={task}
        completedSteps={completedSteps}
        phase={phase}
        detail={detail}
        processing={processing}
        failed={stepFailed}
        complete={writebackDone}
      />
    </section>
  );
}

export function FeishuTaskMonitorPage({
  service,
  label,
  openTable,
}: {
  service: FeishuTaskService;
  label: string;
  openTable?: () => Promise<void>;
}) {
  const [state, setState] = useState<FeishuRunnerState>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useNotification(error || state?.error, "error", "任务操作失败");
  useEffect(() => {
    let alive = true;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const next = await service.workspace();
        if (alive) setState(next);
      } catch (reason) {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        pending = false;
      }
    };
    void refresh();
    const unsubscribe = service.onChanged(() => void refresh());
    const timer = setInterval(() => void refresh(), 2000);
    return () => {
      alive = false;
      unsubscribe();
      clearInterval(timer);
    };
  }, [service]);
  const action = async () => {
    setBusy(true);
    setError("");
    try {
      setState(await (state?.running ? service.pause() : service.start()));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  const status = !state
    ? "加载中"
    : state.stopping
      ? "正在停止"
      : state.phase === "error"
        ? "连接异常"
        : !state.running
          ? "未运行"
          : {
              idle: "待处理",
              reading: "读取中",
              waiting: "等待任务",
              processing: "处理中",
              writing: "保存中",
            }[state.phase];
  return (
    <main className="flex h-full min-h-0 flex-col overflow-auto">
      <WorkspaceActions label={`${label}操作`}>
        {openTable && <Button size="sm" variant="outline" onClick={() => {
          setError("");
          void openTable().catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
        }}>打开 Folio 表格</Button>}
        <StatusTag tone={state?.stopping ? "waiting" : state?.phase === "error" ? "error"
          : !state?.running ? "neutral" : ["idle", "waiting"].includes(state.phase) ? "waiting" : "active"}>
          {status}
        </StatusTag>
        <Button size="sm" disabled={!state || busy || state.stopping} onClick={() => void action()}>
          {state?.stopping || (busy && state?.running)
            ? "正在停止…"
            : busy
              ? "启动中…"
              : state?.running
                ? "停止"
                : "开始"}
        </Button>
      </WorkspaceActions>
      <div className={managementContentClass}>
        <div data-skeleton-transition>
          {!state && !error ? (
            <ManagementListSkeleton label="正在读取任务进度" rows={2} />
          ) : state ? (
            <FeishuTaskCard state={state} />
          ) : (
            <StateView variant="offline" title="无法读取任务进度" description="正在自动重连" />
          )}
        </div>
      </div>
    </main>
  );
}
