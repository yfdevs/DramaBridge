import { FailureTooltip } from "@/components/ui/failure-tooltip";
import { StatusTag } from "@/components/ui/status-tag";
import { taskStatusTone } from "@/pages/shared/task-status-tone";

export const youtubeTaskLabels: Record<string, string> = {
  queued: "排队中",
  downloading: "下载中",
  processing: "处理中",
  uploading: "上传中",
  waiting: "等待中",
  completed: "已完成",
  paused: "已暂停",
  failed: "失败",
  cancelled: "已取消",
};

export const youtubeModeLabels: Record<string, string> = {
  merge: "合并人声版",
  mute: "合并静音版",
  episodes: "逐集人声版",
  episodes_mute: "逐集静音版",
};

export const youtubeActiveStatuses = ["downloading", "processing", "uploading", "waiting"];

export function youtubeProgressTone(status: string, running: boolean) {
  if (status === "completed") return "complete";
  if (status === "failed") return "failed";
  if (!running || !["downloading", "processing", "uploading"].includes(status)) return "paused";
  return "active";
}

export function YoutubeTaskStatus({ status, reason, running=true }: { status: string; reason?: string | null;running?:boolean }) {
  const needsService=!running&&(youtubeActiveStatuses.includes(status)||status==="queued");
  return (
    <FailureTooltip reason={needsService ? "服务未启动，任务未执行，进度为上次记录" : reason}>
      <StatusTag tone={needsService ? "neutral" : taskStatusTone(status)}>
        {needsService ? "待启动" : youtubeTaskLabels[status] ?? status}
      </StatusTag>
    </FailureTooltip>
  );
}
