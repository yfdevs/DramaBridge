import {youtubeAccountName} from "@/platforms/youtube-drama/names";
import { useEffect, useState } from "react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { ChevronDownIcon } from "@/components/ui/solar-icons";
import { Link } from "react-router-dom";
import { useWorkspacePageActive } from "@/components/workspace-toolbar";
import { youtubeService, type YoutubeTask } from "@/platforms/youtube-drama/service";
import { youtubeModeLabels } from "./task-status";
import { YoutubeTaskProgress, youtubeDuration, youtubeStageLabels } from "./task-progress";
import { youtubeTaskFailure } from "./task-failure";
import { YoutubeEpisodeProgress } from "./episode-progress";
import { YoutubeTaskFailurePanel } from "./task-failure-panel";

export function YoutubeTaskDetails({
  task,
  running,
  onClose,
}: {
  task: YoutubeTask | null;
  running: boolean;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<YoutubeTask | null>(null);
  const [error, setError] = useState("");
  const id = task?.id;
  const active = useWorkspacePageActive();
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    setDetail(null);
    setError("");
    if (!id || !active) return;
    setLoading(true);
    let disposed = false,
      busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const next = await youtubeService.request<YoutubeTask>(
          `/api/tasks/${encodeURIComponent(id)}`,
        );
        if (!disposed) {
          setDetail(next);
          setError("");
        }
      } catch (e) {
        if (!disposed) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!disposed) setLoading(false);
        busy = false;
      }
    };
    void load();
    const timer = running ? setInterval(() => void load(), 2500) : undefined;
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [id, running, active, reload]);
  const current = detail?.id === id ? detail : task;
  const failure = current ? youtubeTaskFailure(current) : null;
  return (
    <Sheet
      open={Boolean(task)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        showCloseButton={false}
        className="youtube-theme gap-0 shadow-none data-[side=right]:w-full data-[side=right]:sm:max-w-xl duration-250 ease-out motion-reduce:transition-none"
      >
        <SheetHeader className="shrink-0 border-b p-5">
          <SheetTitle className="break-words text-base">{task?.payload.resourceName}</SheetTitle>
          <SheetDescription>任务详情 · 进度、失败原因与执行记录</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5 [overflow-wrap:anywhere]">
          {loading && <p role="status" className="text-xs text-muted-foreground">正在读取最新详情…</p>}
          {error && <div role="status" className="space-y-2 rounded-md bg-muted p-3 text-sm">
            <p>详情更新失败，当前显示上次记录。此问题不代表任务执行失败。</p>
            <p className="break-words text-xs text-muted-foreground">{error}</p>
            <Button size="sm" variant="outline" onClick={() => setReload(value => value + 1)}>重新读取详情</Button>
          </div>}
          {current && failure && <>
            <YoutubeTaskFailurePanel key={current.id} task={current} />
            {failure.code.startsWith("AUTH_") && <Button size="sm" variant="outline" className="self-start"
              nativeButton={false} render={<Link to="/youtube-drama/accounts" />} onClick={onClose}>管理账号</Button>}
          </>}
          {current && (
            <>
              <section aria-label="任务进度" className="shrink-0">
                <YoutubeTaskProgress task={current} showError={false} running={running} />
              </section>
              <YoutubeEpisodeProgress task={current} loading={loading} />
              <dl className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-5 gap-y-3 text-sm">
                {!current.payload.noUpload && <><dt className="text-muted-foreground">上传方式</dt><dd>{current.payload.uploadMethod === "browser" ? (current.payload.rightsManagement ? "浏览器自动化（版权维护）" : "浏览器自动化（仅上传，不提交发布）") : "YouTube API"}</dd></>}
                <dt className="text-muted-foreground">处理方式</dt>
                <dd>
                  {youtubeModeLabels[current.payload.mode ?? "merge"] ?? current.payload.mode}
                </dd>
                {current.payload.accountName && !current.payload.noUpload && (
                  <>
                    <dt className="text-muted-foreground">上传账号</dt>
                    <dd>{youtubeAccountName(current.payload.accountName)}</dd>
                  </>
                )}
                {current.payload.title &&
                  current.payload.title !== current.payload.resourceName && (
                    <>
                      <dt className="text-muted-foreground">上传标题</dt>
                      <dd className="break-words">{current.payload.title}</dd>
                    </>
                  )}
              </dl>
            </>
          )}
          {current && (
            <details key={current.id} className="group shrink-0 border-t pt-4">
              <summary className="flex cursor-pointer list-none items-center justify-between rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                任务信息与各步骤耗时
                <ChevronDownIcon className="size-4 group-open:rotate-180" aria-hidden="true" />
              </summary>
              <dl className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-3 text-xs">
                <dt className="text-muted-foreground">任务编号</dt>
                <dd className="break-all">{current.id}</dd>
                <dt className="text-muted-foreground">更新时间</dt>
                <dd>{new Date(current.updated).toLocaleString("zh-CN", { hour12: false })}</dd>
                <dt className="text-muted-foreground">创建时间</dt>
                <dd>{new Date(current.created).toLocaleString("zh-CN", { hour12: false })}</dd>
                {Object.entries(current.timings?.stages ?? {})
                  .filter(([, timing]) => timing.elapsedSeconds >= 1)
                  .map(([stage, timing]) => (
                    <div key={stage} className="contents">
                      <dt className="text-muted-foreground">
                        {youtubeStageLabels[stage] ?? stage}
                      </dt>
                      <dd className="tabular-nums">{youtubeDuration(timing.elapsedSeconds)}{timing.lastOutcome === "failed" ? " · 未完成" : timing.lastOutcome === "completed" ? " · 已完成" : ""}</dd>
                    </div>
                  ))}
              </dl>
            </details>
          )}
        </div>
        <div className="flex shrink-0 justify-end border-t p-4">
          <Button size="sm" variant="outline" onClick={onClose}>
            关闭
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
