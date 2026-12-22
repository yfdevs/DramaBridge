import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { motion, useReducedMotion } from "motion/react";

import { ChevronUpIcon } from "@/components/ui/solar-icons";

type DriveFocusProps = {
  trigger: HTMLButtonElement;
  pinned: boolean;
  onEnter: () => void;
  onLeave: () => void;
  onPin: () => void;
  onClose: () => void;
  title: string;
  children: ReactNode;
};

// Overlap feathered masks so fine detail disappears before larger shapes do.
const depthLayers = [
  { blur: 2, solid: 60, edge: 100 },
  { blur: 6, solid: 46, edge: 84 },
  { blur: 16, solid: 34, edge: 69 },
];

const settle = [0.22, 0.78, 0.25, 1] as const;

export function DriveStep({
  children,
  className,
  delay = 0,
}: {
  children: ReactNode;
  className?: string;
  delay?: number;
}) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      className={className}
      initial={reduced ? false : { opacity: 0, y: -12, filter: "blur(9px)" }}
      animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
      transition={{
        delay: reduced ? 0 : delay,
        duration: reduced ? 0 : 0.32,
        ease: settle,
        y: reduced ? { duration: 0 } : { type: "spring", stiffness: 335, damping: 27, delay },
      }}
    >
      {children}
    </motion.div>
  );
}

export function DriveFocus({
  trigger,
  title,
  children,
  onClose,
  pinned,
  onEnter,
  onLeave,
  onPin,
}: DriveFocusProps) {
  const reduced = useReducedMotion();
  const region = useRef<HTMLElement>(null);
  const overlay = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const layer = overlay.current;
    if (!layer) return;
    const align = () => {
      const { left, right } = trigger.getBoundingClientRect();
      layer.style.setProperty("--drive-left", `${left}px`);
      layer.style.setProperty("--drive-right", `${right}px`);
    };
    align();
    const observer = new ResizeObserver(align);
    // Changing a neighboring percentage can shift the trigger without resizing it.
    for (const item of trigger.parentElement?.children ?? [trigger]) observer.observe(item);
    observer.observe(layer);
    return () => observer.disconnect();
  }, [trigger]);

  useEffect(() => {
    if (pinned && !region.current?.contains(document.activeElement))
      region.current?.focus({ preventScroll: true });
  }, [title, pinned]);

  return (
    <div
      ref={overlay}
      style={{ pointerEvents: pinned ? "auto" : "none" }}
      className="drive-overlay fixed inset-x-0 bottom-0 top-(--app-titlebar-height) z-[99998] [-webkit-app-region:no-drag]"
    >
      {/* Keep opacity off the parent so each filter can sample the workspace. */}
      {depthLayers.map(({ blur, solid, edge }, index) => (
        <motion.div
          key={blur}
          aria-hidden
          className="drive-depth"
          style={{
            maskImage: `radial-gradient(var(--drive-focus), black calc(var(--reach) * ${solid}%), transparent calc(var(--reach) * ${edge}%))`,
          }}
          initial={reduced ? false : { "--reach": 0.06, opacity: 0, backdropFilter: "blur(0px)" }}
          animate={{ "--reach": 1, opacity: 1, backdropFilter: `blur(${blur}px)` }}
          transition={{
            duration: reduced ? 0 : 0.58,
            delay: reduced ? 0 : index * 0.04,
            ease: [0.32, 0.04, 0.19, 1],
          }}
          exit={{
            "--reach": 0.06,
            opacity: 0,
            backdropFilter: "blur(0px)",
            transition: { duration: reduced ? 0 : 0.34, ease: [0.5, 0, 0.65, 1] },
          }}
        />
      ))}
      <motion.section
        ref={region}
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
        onFocus={(event) => {
          if (!pinned && event.target !== event.currentTarget) onPin();
        }}
        id="drive-focus"
        aria-label={title}
        tabIndex={-1}
        className="pointer-events-auto absolute top-0 left-(--drive-inset) max-h-full w-(--drive-width) max-w-full overflow-y-auto overscroll-contain p-(--drive-padding) text-xs text-foreground outline-none"
        animate={{ opacity: 1, filter: "blur(0px)" }}
        exit={{
          opacity: 0,
          filter: reduced ? "none" : "blur(6px)",
          transition: { duration: reduced ? 0 : 0.21 },
        }}
      >
        {/* Swap content with its anchor in one render. DriveStep handles the entrance. */}
        <div key={title} className="space-y-4">
          {children}
          <DriveStep delay={0.32} className="flex justify-center">
            <motion.button
              type="button"
              aria-label="收起详情"
              onClick={onClose}
              initial="idle"
              whileHover="active"
              whileFocus="active"
              whileTap={reduced ? undefined : { scale: 0.95 }}
              className="inline-flex h-6 cursor-pointer items-center justify-center rounded-full px-2 text-[11px] text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring motion-safe:transition-colors"
            >
              <motion.span variants={{ idle: { y: 0 }, active: { y: reduced ? 0 : -1.5 } }}>
                <ChevronUpIcon className="size-3" aria-hidden />
              </motion.span>
              <motion.span
                aria-hidden
                className="overflow-hidden whitespace-nowrap"
                variants={{
                  idle: { width: 0, opacity: 0 },
                  active: { width: "auto", opacity: 1 },
                }}
                transition={{ duration: reduced ? 0 : 0.18, ease: settle }}
              >
                <span className="pl-1">收起</span>
              </motion.span>
            </motion.button>
          </DriveStep>
        </div>
      </motion.section>
    </div>
  );
}
