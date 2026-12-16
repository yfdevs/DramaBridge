import { isEpisodeMode } from "./task-modes";
import { OverflowText } from "@/components/ui/overflow-text";
import {YoutubeOverallProgress} from "./overall-progress";
import type { YoutubeTask } from "@/platforms/youtube-drama/service";
import { YoutubeTaskStatus, youtubeActiveStatuses } from "./task-status";
import { youtubeTaskFailure } from "./task-failure";
import {
  youtubeBytes,
  youtubeSpeed,
  youtubeTaskElapsed,
  youtubeProcessingPercent,
  youtubeMediaLabel,
  youtubeOverallProgress,
  youtubeRetryLabel,
  youtubeTaskStage,
} from "./task-progress-data";

export const youtubeStageLabels: Record<string, string> = {
  queued: "排队等待",
  downloading: "下载素材",
  preparing: "准备处理",
  waiting_resources: "等待处理",
  waiting_download: "等待下载",
  waiting_upload: "等待上传",
  waiting_upload_retry: "等待重试上传",
  waiting_retry: "等待自动重试",
  waiting: "等待网盘恢复",
  scanning: "扫描素材",
  probing: "分析素材",
  normalizing: "处理片段",
  repairing: "修复片段",
  checking_segments: "复核片段",
  aligning_audio: "对齐音轨",
  merging: "合并视频",
  validating: "校验合并原片",
  validating_output: "校验最终成片",
  checking_timestamps: "检查时间轴",
  extracting: "提取音轨",
  loading_model: "加载模型",
  separating: "分离人声",
  saving_audio: "保存人声",
  remuxing: "合成视频",
  muting: "移除音轨",
  compressing: "压缩视频",
  authorizing: "验证账号",
  uploading: "上传视频",
  thumbnail: "设置封面",
  completed: "处理完成",
};

export function youtubeDuration(value: number) {
  const seconds = Math.max(0, Math.floor(value));
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}小时${Math.floor(seconds / 60) % 60}分`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}分${seconds % 60}秒`;
  return `${seconds}秒`;
}

export function YoutubeTaskProgress({
  task,
  open,
  showError = true,
  compact = false,
  running = true,
}: {
  task: YoutubeTask;
  open?: () => void;
  showError?: boolean;
  compact?: boolean;
  running?:boolean;
}) {
  const progress =
    task.progress ??
    (task.status === "processing"
      ? { stage: "preparing", message: "正在启动处理进程，等待阶段信息" }
      : null);
  const needsService=!running&&(youtubeActiveStatuses.includes(task.status)||task.status==="queued");
  const active = running&&youtubeActiveStatuses.includes(task.status);
  const retry = running ? youtubeRetryLabel(task) : "";
  const showDetails = active || !!retry || task.status === "paused" || task.status === "failed";
  const percent = youtubeProcessingPercent(task);
  const overall = youtubeOverallProgress(task);
  const elapsed = youtubeTaskElapsed(task, running);
  const showProgress = showDetails;
  const transfer =
    typeof progress?.transferredBytes === "number" &&
    Number.isFinite(progress.transferredBytes) &&
    progress.transferredBytes >= 0 &&
    typeof progress?.totalBytes === "number" &&
    Number.isFinite(progress.totalBytes) &&
    progress.totalBytes > 0
      ? `${youtubeBytes(progress.transferredBytes)} / ${youtubeBytes(progress.totalBytes)}`
      : undefined;
  const speed = youtubeSpeed(progress?.speedText);
  const failure = youtubeTaskFailure(task);
  const resolvedStage = failure?.stage ?? youtubeTaskStage(task);
  const downloadMessage = task.status === "downloading" && progress?.stage === "downloading" ? progress.message : undefined;
  const stageName = task.status === "downloading" && (progress?.downloadAttempt ?? 1) > 1
    ? "重新下载素材" : youtubeStageLabels[resolvedStage ?? ""] ?? "处理中";
  const episode = isEpisodeMode(task.payload.mode) && progress?.episodeIndex && progress.episodeCount
    ? ` ${progress.episodeIndex}/${progress.episodeCount} 集` : "";
  const stage = resolvedStage && showDetails ? youtubeMediaLabel(task, stageName) + episode : "";
  const stalled = active && (progress?.lastAdvanceSeconds ?? 0) >= 30;
  const shimmerStage =
    !stalled &&
    !task.error &&
    Boolean(stage) &&
    ["downloading", "processing", "uploading"].includes(task.status);
  const episodes = isEpisodeMode(task.payload.mode) && task.result?.episodeCount
    ? `已${task.payload.noUpload ? "处理" : "上传"} ${task.result.completedEpisodes ?? 0}/${task.result.episodeCount} 集`
    : undefined;
  if (compact) {
    const label = needsService ? "启动服务后继续"
      : task.status === "failed" ? failure?.title ?? "处理失败"
      : retry ? [retry, progress?.message].filter(Boolean).join(" · ") : downloadMessage || stage;
    return (
      <div
        className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 text-xs"
      >
          <OverflowText as="span"
            title={[retry,stage,episodes,failure?`${failure.reason}\n${failure.action}`:progress?.message,transfer,speed].filter(Boolean).join("\n")}
            className={`min-w-0 flex-1 truncate ${task.error ? "text-destructive" : "text-muted-foreground"} ${shimmerStage ? "motion-safe:shimmer" : ""}`}
          >
            {label || "—"}
          </OverflowText>
          <div className="flex shrink-0 items-center gap-1">
          <YoutubeOverallProgress task={task} running={running} />
          <span aria-label="任务总进度百分比" className="w-11 shrink-0 text-right tabular-nums">{Number(overall.percent.toFixed(1))}%</span>
        </div>
      </div>
    );
  }
  return (
    <div className="min-w-0 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <YoutubeTaskStatus status={task.status} running={running} />
        {showProgress && (
          <span
            className="tabular-nums text-muted-foreground"
            title={task.status === "completed" ? "任务已完成" : "当前阶段进度"}
          >
            {percent === null ? task.status === "failed" ? "未记录进度" : "等待进度" : `${Number(percent.toFixed(1))}%`}
          </span>
        )}
      </div>
      {needsService&&<p className="mt-2 text-muted-foreground">服务未启动，任务未执行。当前进度为上次记录，启动服务后继续。</p>}
      {retry && (
        <p role="status" className="mt-2 text-[var(--youtube-warning-text)]">
          {progress?.message}，{retry}
        </p>
      )}
      {!!task.auto_retry_count && !task.retry_at && (active || task.status === "failed" || task.status === "completed") && (
        <p className="mt-2 text-muted-foreground">已自动重试 {task.auto_retry_count} 次</p>
      )}
      {showProgress && (
        <div
          role="progressbar"
          aria-label={`${task.payload.resourceName}当前阶段进度`}
          aria-valuenow={percent ?? undefined}
          aria-valuetext={percent === null ? task.status === "failed" ? "本次未记录进度" : "正在准备，等待进度数据" : undefined}
          aria-valuemin={0}
          aria-valuemax={100}
          className="mt-2 h-1 overflow-hidden rounded-full bg-muted"
        >
          {percent !== null && <div className="h-full rounded-full bg-blue-600 dark:bg-blue-400" style={{ width: `${percent}%` }} />}
        </div>
      )}
      {stage && showDetails && (
        <p className="mt-1.5 font-medium">
          <span className={shimmerStage ? "motion-safe:shimmer" : undefined}>{stage}</span>
        </p>
      )}
      {showDetails && (
        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
          {episodes && <span>{episodes}</span>}
          {elapsed !== undefined && Number.isFinite(elapsed) && (
            <span>耗时 {youtubeDuration(elapsed)}</span>
          )}
          {transfer && <span>{transfer}</span>}
          {speed && progress?.stage === "downloading" && <span>{speed}</span>}
          {progress?.totalItems && !progress.episodeIndex && !["aligning_audio", "repairing"].includes(progress.stage ?? "") ? (
            <span>
              {progress.completedItems ?? 0} / {progress.totalItems} 项
            </span>
          ) : null}
        </div>
      )}
      {active && downloadMessage && <p role="status" className="mt-1 text-[var(--youtube-warning-text)]">{downloadMessage}</p>}
      {active && !downloadMessage && (progress?.lastAdvanceSeconds ?? 0) >= 30 && (
        <p className="mt-1 text-[var(--youtube-warning-text)]">进度暂无变化</p>
      )}
      {showError &&
        failure &&
        (open ? (
          <OverflowText as="button"
            className="mt-1.5 block w-full truncate text-left text-destructive hover:underline"
            title={`${failure.reason}\n${failure.action}`}
            onClick={open}
          >
            {failure.title}
          </OverflowText>
        ) : (
          <p className="mt-1.5 break-words text-destructive">{failure.title}</p>
        ))}
    </div>
  );
}
