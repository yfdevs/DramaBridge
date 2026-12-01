import { motion, useReducedMotion } from "motion/react";
import type { YoutubeTask } from "@/platforms/youtube-drama/service";
import { youtubeOverallProgress } from "./task-progress-data";

export function YoutubeOverallProgress({ task, running = true }: { task: YoutubeTask; running?: boolean }) {
  const progress = youtubeOverallProgress(task);
  const reduced = useReducedMotion();
  const active = running && ["downloading", "processing", "uploading"].includes(task.status);
  return (
    <span role="progressbar" aria-label={running ? "任务总进度" : "上次记录的总进度"}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress.percent)}
      aria-valuetext={`已完成 ${progress.done}/${progress.steps.length} 个大步骤${active && progress.steps[progress.done] ? `，正在${progress.steps[progress.done]}` : ""}`}
      className="relative mx-1 flex h-5 w-56 shrink-0 items-center gap-0.5">
      {progress.groups.map((group, index) => {
        const state = index < progress.done ? "complete" : index === progress.done && active ? "active" : "pending";
        const fill = group.parts.reduce((sum, part) => sum + part.fill, 0) / group.parts.length * 100;
        return (
          <span key={group.label} aria-hidden="true" data-youtube-overall-segment={index} data-state={state}
            title={`${group.label}：${state === "complete" ? "已完成" : state === "active" ? "进行中" : "等待开始"}`}
            className="relative flex h-2 min-w-0 flex-1 overflow-hidden rounded-[3px] bg-muted">
            <motion.span initial={false} animate={{ width: `${fill}%` }}
              transition={{ duration: reduced ? 0 : 0.25, ease: "easeOut" }}
              className={`absolute inset-y-0 left-0 rounded-[3px] ${!running && task.status !== "completed" ? "bg-muted-foreground/50" : state === "complete" ? "bg-emerald-600 dark:bg-emerald-400" : "bg-blue-600 dark:bg-blue-400"}`} />
            {index === progress.done && group.parts.length > 1 && [20, 40, 60, 80].map(position => (
              <span key={position} className="pointer-events-none absolute inset-y-0 w-px bg-background/65" style={{ left: `${position}%` }} />
            ))}
          </span>
        );
      })}
    </span>
  );
}
