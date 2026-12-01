"use client"

import { Progress as ProgressPrimitive } from "@base-ui/react/progress"
import { cn } from "cn"
import { motion, useReducedMotion, type HTMLMotionProps } from "motion/react"

function Progress({
  className,
  children,
  value,
  ...props
}: ProgressPrimitive.Root.Props) {
  return (
    <ProgressPrimitive.Root
      value={value}
      data-slot="progress"
      className={cn("flex flex-wrap gap-3", className)}
      {...props}
    >
      {children}
      <ProgressTrack>
        <ProgressIndicator />
      </ProgressTrack>
    </ProgressPrimitive.Root>
  )
}

function ProgressTrack({ className, ...props }: ProgressPrimitive.Track.Props) {
  return (
    <ProgressPrimitive.Track
      className={cn(
        "relative flex h-1.5 w-full items-center overflow-hidden rounded-full bg-muted shadow-[inset_0_1px_2px_rgb(0_0_0/0.06)]",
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
  ...props
}: ProgressPrimitive.Indicator.Props) {
  const reduced = useReducedMotion()
  return (
    <ProgressPrimitive.Indicator
      data-slot="progress-indicator"
      className={cn("relative h-full rounded-[inherit] bg-primary after:pointer-events-none after:absolute after:inset-x-0 after:top-0 after:h-px after:bg-white/20", className)}
      render={render ?? ((elementProps, state) => {
        const { style, ...rest } = elementProps
        const { width, ...remainingStyle } = style ?? {}
        const unknown = state.status === "indeterminate"
        return <motion.div {...rest as HTMLMotionProps<"div">} style={remainingStyle} initial={false}
          animate={{width:unknown?"35%":width, x:unknown&&!reduced?["-110%","310%"]:0,opacity:unknown&&reduced?0.6:1}}
          transition={unknown&&!reduced?{x:{duration:1.5,repeat:Infinity,ease:"easeInOut"},width:{duration:0}}:
            {width:{duration:reduced?0:0.38,ease:[0.22,1,0.36,1]},x:{duration:0},opacity:{duration:0.2}}} />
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
