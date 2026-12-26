import { TaskOverallProgress } from "@/pages/shared/task-overall-progress";
import type { YoutubeTask } from "@/platforms/youtube-drama/service";
import { youtubeOverallProgress } from "./task-progress-data";
import { youtubeProgressTone } from "./task-status";

export function YoutubeOverallProgress({ task, running = true }: { task: YoutubeTask; running?: boolean }) {
  return (
    <TaskOverallProgress
      progress={youtubeOverallProgress(task)}
      tone={youtubeProgressTone(task.status, running)}
      label={running ? "任务总进度" : "上次记录的总进度"}
    />
  );
}
