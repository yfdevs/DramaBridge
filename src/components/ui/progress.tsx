"use client"

import { Progress as ProgressPrimitive } from "@base-ui/react/progress"
import { cn } from "cn"
import { motion, useReducedMotion, type HTMLMotionProps } from "motion/react"

export const progressColors = {
  active: "bg-linear-to-r from-cyan-400 to-blue-500",
  complete: "bg-linear-to-r from-teal-400 to-emerald-500",
  failed: "bg-linear-to-r from-orange-400 to-rose-500",
  paused: "bg-muted-foreground/60",
}

type ProgressTone = keyof typeof progressColors

function Progress({
  className,
  children,
  value,
  max = 100,
  tone = value === max ? "complete" : "active",
  ...props
}: ProgressPrimitive.Root.Props & { tone?: ProgressTone }) {
  return (
    <ProgressPrimitive.Root
      value={value}
      max={max}
      data-tone={tone}
      data-slot="progress"
      className={cn("flex flex-wrap gap-3", className)}
      {...props}
    >
      {children}
      <ProgressTrack>
        <ProgressIndicator tone={tone} />
      </ProgressTrack>
    </ProgressPrimitive.Root>
  )
}

function ProgressTrack({ className, ...props }: ProgressPrimitive.Track.Props) {
  return (
    <ProgressPrimitive.Track
      className={cn(
        "progress-ticks relative flex h-3 w-full items-center overflow-hidden bg-foreground/10 dark:bg-foreground/15",
        className
      )}
      data-slot="progress-track"
      {...props}
    />
  )
}

function ProgressIndicator({
  className,
  render,
  tone = "active",
  ...props
}: ProgressPrimitive.Indicator.Props & { tone?: ProgressTone }) {
  const reduced = useReducedMotion()
  return (
    <ProgressPrimitive.Indicator
      data-slot="progress-indicator"
      className={cn("h-full", progressColors[tone], className)}
      render={render ?? ((elementProps, state) => {
        const { style, ...rest } = elementProps
        const { width, ...remainingStyle } = style ?? {}
        const unknown = state.status === "indeterminate"
        const sweep = unknown && tone === "active" && !reduced
        return (
          <motion.div
            {...rest as HTMLMotionProps<"div">}
            style={remainingStyle}
            initial={false}
            animate={{
              width: unknown ? (tone === "active" ? "35%" : "0%") : width,
              x: sweep ? ["-110%", "310%"] : "0%",
              opacity: unknown && reduced ? 0.6 : 1,
            }}
            transition={{
              width: { duration: unknown || reduced ? 0 : 0.3, ease: "easeOut" },
              x: sweep ? { duration: 1.5, repeat: Infinity, ease: "easeInOut" } : { duration: 0 },
              opacity: { duration: 0 },
            }}
          />
        )
      })}
      {...props}
    />
  )
}

function ProgressLabel({ className, ...props }: ProgressPrimitive.Label.Props) {
  return (
    <ProgressPrimitive.Label
      className={cn("text-sm font-medium", className)}
      data-slot="progress-label"
      {...props}
    />
  )
}

function ProgressValue({ className, ...props }: ProgressPrimitive.Value.Props) {
  return (
    <ProgressPrimitive.Value
      className={cn(
        "ml-auto text-sm text-muted-foreground tabular-nums",
        className
      )}
      data-slot="progress-value"
      {...props}
    />
  )
}

export {
  Progress,
  ProgressTrack,
  ProgressIndicator,
  ProgressLabel,
  ProgressValue,
}
