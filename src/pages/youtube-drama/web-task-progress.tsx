import { Progress } from "@/components/ui/progress";
import { youtubeProgressTone } from "./task-status";
import { TableCell } from "@/components/ui/table";
import { isEpisodeMode } from "./task-modes";
import type { YoutubeTask } from "@/platforms/youtube-drama/service";
import { youtubeStageLabels } from "./task-progress";
import {
  youtubeMediaLabel,
  youtubeRetryLabel,
  youtubeProcessingPercent,
} from "./task-progress-data";
import { youtubeTaskFailure } from "./task-failure";

export function YoutubeWebTaskProgress({
  task,
  running = true,
  table = false,
}: {
  task: YoutubeTask;
  running?: boolean;
  table?: boolean;
}) {
  const percent = youtubeProcessingPercent(task);
  const progress = task.progress;
  const episodeCount = task.result?.episodeCount;
  const retry = running ? youtubeRetryLabel(task) : "";
  const needsService =
    !running &&
    ["queued", "downloading", "processing", "uploading", "waiting"].includes(task.status);
  const label = needsService
    ? "启动服务后继续"
    : task.status === "completed"
      ? "已完成"
      : task.status === "failed"
        ? (youtubeTaskFailure(task)?.title ?? "处理失败")
        : task.status === "queued"
          ? retry || "等待执行"
          : task.status === "paused"
            ? "已暂停"
            : task.status === "cancelled"
              ? "已取消"
              : youtubeMediaLabel(task, youtubeStageLabels[progress?.stage ?? ""] ?? "等待进度");
  const episode =
    isEpisodeMode(task.payload.mode) && episodeCount
      ? `已${task.payload.noUpload ? "处理" : "上传"} ${task.result?.completedEpisodes ?? 0}/${episodeCount} 集`
      : isEpisodeMode(task.payload.mode) && progress?.episodeIndex && progress.episodeCount
        ? `第 ${progress.episodeIndex}/${progress.episodeCount} 集`
        : "";
  const title = [label, episode, progress?.message].filter(Boolean).join("\n");
  const stage = (
    <span
      className={`min-w-0 flex-1 truncate ${task.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
    >
      {needsService || retry
        ? label
        : task.status === "downloading" && progress?.message
          ? progress.message
          : episode || label}
    </span>
  );
  const meter = (
    <div className="flex items-center gap-1">
      <Progress
        className="w-12 shrink-0"
        tone={youtubeProgressTone(task.status, running)}
        value={percent}
        aria-label={`${task.payload.resourceName}当前阶段进度`}
        aria-valuetext={percent === null ? task.status === "failed" ? "本次未记录进度" : "正在准备，等待进度数据" : undefined}
      />
      <span className="w-10 shrink-0 text-right tabular-nums text-muted-foreground">
        {percent === null ? "—" : `${Number(percent.toFixed(1))}%`}
      </span>
    </div>
  );
  return table ? (
    <>
      <TableCell>
        <div className="flex min-w-0" title={title}>
          {stage}
        </div>
      </TableCell>
      <TableCell>{meter}</TableCell>
    </>
  ) : (
    <div className="flex h-6 min-w-0 items-center gap-2" title={title}>
      {stage}
      {meter}
    </div>
  );
}

export function youtubeWebCreatedTime(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
