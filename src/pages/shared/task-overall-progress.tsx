import { progressColors } from "@/components/ui/progress";
import { motion, useReducedMotion } from "motion/react";

type TaskProgress = {
  steps: readonly string[];
  done: number;
  percent: number;
  groups: { label: string; parts: { fill: number }[] }[];
};

export function TaskOverallProgress({ progress, tone, label = "任务总进度" }: {
  progress: TaskProgress;
  tone: keyof typeof progressColors;
  label?: string;
}) {
  const reduced = useReducedMotion();
  const active = tone === "active";
  return (
    <div className="flex items-center gap-2">
      <span
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Number(progress.percent.toFixed(1))}
        aria-valuetext={`已完成 ${progress.done}/${progress.steps.length} 个大步骤${active && progress.steps[progress.done] ? `，正在${progress.steps[progress.done]}` : ""}`}
        className="relative flex h-5 min-w-0 flex-1 items-center gap-0.5"
      >
        {progress.groups.map((group, index) => {
          const state =
            index < progress.done
              ? "complete"
              : index === progress.done && (active || tone === "failed")
                ? tone
                : "pending";
          const fill =
            (group.parts.reduce((sum, part) => sum + part.fill, 0) / group.parts.length) * 100;
          return (
            <span
              key={group.label}
              aria-hidden="true"
              data-overall-segment={index}
              data-state={state}
              title={`${group.label}：${state === "complete" ? "已完成" : state === "active" ? "进行中" : state === "failed" ? "失败" : "等待开始"}`}
              className="progress-ticks relative h-3 min-w-0 flex-1 overflow-hidden bg-foreground/10 [--tick-width:25%] dark:bg-foreground/15"
            >
              <motion.span
                initial={false}
                animate={{ width: `${fill}%` }}
                transition={{ duration: reduced ? 0 : 0.25, ease: "easeOut" }}
                className={`absolute inset-y-0 left-0 ${progressColors[state === "complete" ? "complete" : tone]}`}
              />
            </span>
          );
        })}
      </span>
      <span aria-label="任务总进度百分比" className="w-11 text-right tabular-nums">
        {Number(progress.percent.toFixed(1))}%
      </span>
    </div>
  );
}
