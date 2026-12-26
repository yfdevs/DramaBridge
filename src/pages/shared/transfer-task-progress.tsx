import { AnimatePresence, animate, motion, useMotionValue, useReducedMotion, useTransform } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "cn";
import { CheckIcon, CheckCircleIcon, CircleAlertIcon, CircleDashedIcon, CircleIcon, PlayIcon, SearchIcon, FileTextIcon, StopCircleIcon } from "@/components/ui/solar-icons";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import type { RecreationTask } from "@/platforms/feishu/task-types";
import { formatErrorMessageLayout } from "@dramabridge/automation-logging/error-layout";

const transferSteps = ["检查任务", "整理并转存素材", "生成分享链接", "保存结果"] as const;
const successColor = "text-emerald-700 dark:text-emerald-400";
// Remember a bounded set of task appearances so navigating back or polling
// cannot replay the initial check animation for an execution already shown.
const seenExecutions = new Set<string>();
const smooth = (value: number) => {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
};
const point = (angle: number) => ({ x: 32 + Math.cos(angle) * 25, y: 32 + Math.sin(angle) * 25 });
const segment = (index: number) => {
  const start = point((index * 90 - 81) * Math.PI / 180);
  const end = point((index * 90 - 9) * Math.PI / 180);
  return `M ${start.x} ${start.y} A 25 25 0 0 1 ${end.x} ${end.y}`;
};
type Flight = { id: number; step: number; kind: "step" | "episodes"; x: number; y: number; dx: number; dy: number };

function CompletionFlight({ flight, onArrive }: { flight: Flight; onArrive: (flight: Flight) => void }) {
  const time = useMotionValue(0);
  const travel = useTransform(time, value => smooth((value - 0.2) / 0.76));
  // One continuous Bezier avoids the velocity breaks of separate keyframes.
  const x = useTransform(travel, t => 3 * (1 - t) ** 2 * t * flight.dx * 0.22
    + 3 * (1 - t) * t ** 2 * flight.dx * 0.78 + t ** 3 * flight.dx);
  const y = useTransform(travel, t => 3 * (1 - t) ** 2 * t * -28
    + 3 * (1 - t) * t ** 2 * (flight.dy - 32) + t ** 3 * flight.dy);
  const scale = useTransform(time, t => 1 - 0.8 * smooth((t - 0.2) / 0.73));
  const checkOpacity = useTransform(time, t => 1 - smooth((t - 0.22) / 0.3));
  const dotOpacity = useTransform(time, t => smooth((t - 0.22) / 0.3));
  const opacity = useTransform(time, t => 1 - smooth((t - 0.96) / 0.04));
  useEffect(() => {
    const playback = animate(time, 1, { duration: flight.kind === "episodes" ? 0.62 : 0.82, ease: "linear", onComplete: () => onArrive(flight) });
    return () => playback.stop();
  }, [time, flight, onArrive]);
  return (
    <motion.span aria-hidden="true" data-transfer-flight data-flight-step={flight.step} data-flight-kind={flight.kind}
      className="pointer-events-none absolute z-10 flex size-4 items-center justify-center"
      style={{ left: flight.x - 8, top: flight.y - 8, x, y, scale, opacity }}>
      <motion.span className="absolute inset-0 rounded-full bg-[var(--transfer-progress)]" style={{ opacity: dotOpacity }} />
      <motion.span style={{ opacity: checkOpacity }}><CheckCircleIcon className={cn("size-4", successColor)} /></motion.span>
    </motion.span>
  );
}

type ProgressState = {
  detail?: string;
  completedSteps: number;
  phase: string;
  processing: boolean;
  failed: boolean;
  complete: boolean;
};

export function TransferTaskProgress({ task, ...state }: ProgressState & { task: RecreationTask }) {
  return <FourStepProgress {...state} steps={transferSteps} executionKey={task.id + ":" + task.createdAt}
    title={task.originalTitle} subtitle={<>
      {Number.isFinite(task.episodeCount) ? `共 ${task.episodeCount} 集，计划转存 ${task.downloadCount} 集` : "集数待修正"}
      {task.results.length > 1 && `，已生成 ${task.results.filter(result => result.shareUrl).length}/${task.results.length} 个版本链接`}
    </>} totalCount={task.downloadCount} reported={task.state === "completed" ? task.downloadCount : task.progress?.completed}
    stage={task.progress?.stage} />;
}

export function FourStepProgress({ steps, executionKey, title, subtitle, totalCount, reported, stage = "", material,
  detail, completedSteps, phase, processing, failed, complete, idle = false, plain = false }: ProgressState & {
  steps: readonly [string, string, string, string];
  executionKey: string;
  title: string;
  subtitle: React.ReactNode;
  totalCount: number;
  reported?: number;
  stage?: string;
  idle?: boolean;
  plain?: boolean;
  material?: { preparation: string; action: string; unit: string; prepared: boolean };
}) {
  const reducedMotion = useReducedMotion();
  const confirmed = Math.min(steps.length, Math.max(0, completedSteps));
  const shimmer = material && processing && !failed && !complete ? "motion-safe:shimmer" : undefined;
  const unit = material?.unit ?? "集";
  const [displayed, setDisplayed] = useState(
    !seenExecutions.has(executionKey) && processing && !complete && !failed ? 0 : confirmed,
  );
  useEffect(() => {
    if (seenExecutions.size >= 128 && !seenExecutions.has(executionKey)) {
      const oldest = seenExecutions.values().next().value;
      if (oldest) seenExecutions.delete(oldest);
    }
    seenExecutions.add(executionKey);
  }, [executionKey]);
  const [flight, setFlight] = useState<Flight>();
  const sequence = useRef(0);
  const container = useRef<HTMLDivElement>(null);
  const sources = useRef<Array<HTMLSpanElement | null>>([]);
  const videoSource = useRef<HTMLSpanElement>(null);
  const destination = useRef<HTMLSpanElement>(null);
  const total = Number.isFinite(totalCount) ? Math.max(0, Math.floor(totalCount)) : 0;
  const count = typeof reported === "number" && Number.isFinite(reported) ? Math.min(total, Math.max(0, Math.floor(reported))) : 0;
  const [episodes, setEpisodes] = useState(count);
  const latest = useRef({ steps: confirmed, episodes: count });
  const [hasCovers, setHasCovers] = useState(stage.includes("封面"));
  useEffect(() => { if (stage.includes("封面")) setHasCovers(true); }, [stage]);

  useEffect(() => {
    latest.current = { steps: confirmed, episodes: Math.max(latest.current.episodes, count) };
    if (reducedMotion || failed || (!processing && !complete) || document.hidden || confirmed < displayed) {
      setFlight(undefined);
      setDisplayed(confirmed);
      setEpisodes(latest.current.episodes);
      return;
    }
    if (flight) return;
    const episodeUpdate = displayed === 1 && latest.current.episodes > episodes;
    if (confirmed <= displayed && !episodeUpdate) return;
    // Prefer the material subsection while videos arrive. Coalesce all newer
    // counts into one acknowledgment rather than queueing a flight per episode.
    const kind = episodeUpdate ? "episodes" : "step";
    const step = episodeUpdate ? 1 : displayed;
    const bounds = container.current?.getBoundingClientRect();
    const from = (episodeUpdate ? videoSource.current : sources.current[displayed])?.getBoundingClientRect();
    const to = destination.current?.getBoundingClientRect();
    if (!bounds || !from || !to) { setDisplayed(confirmed); setEpisodes(latest.current.episodes); return; }
    const x = from.left + from.width / 2 - bounds.left;
    const y = from.top + from.height / 2 - bounds.top;
    const fill = episodeUpdate && total > 0 ? latest.current.episodes / total : 1;
    const end = point((step * 90 - 81 + 72 * fill) * Math.PI / 180);
    setFlight({ id: ++sequence.current, step, kind, x, y,
      dx: to.left - bounds.left + end.x * to.width / 64 - x,
      dy: to.top - bounds.top + end.y * to.height / 64 - y });
  }, [confirmed, displayed, flight, count, episodes, total, reducedMotion, failed, processing, complete]);

  useEffect(() => {
    const settle = () => { setFlight(undefined); setDisplayed(latest.current.steps); setEpisodes(latest.current.episodes); };
    const visibility = () => { if (document.hidden) settle(); };
    window.addEventListener("resize", settle);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("resize", settle);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  const arrived = useCallback((finished: Flight) => {
    if (finished.kind === "episodes") setEpisodes(latest.current.episodes);
    else setDisplayed(previous => Math.max(previous, finished.step + 1));
    setFlight(undefined);
  }, []);
  const allDone = complete && displayed === steps.length && !flight;
  const materialRatio = total > 0 ? Math.min(1, episodes / total) : 0;
  const segmentFill = (index: number) => index < displayed ? 1 : index === 1 && displayed === 1 ? materialRatio : 0;
  const percent = Math.round((displayed + (displayed === 1 ? materialRatio : 0)) / steps.length * 100);
  const observedEpisodes = Math.max(episodes, count);
  const actualPercent = Math.round((confirmed + (confirmed === 1 && total > 0 ? observedEpisodes / total : 0)) / steps.length * 100);
  const scanned = confirmed > 1 || observedEpisodes > 0 || (material?.prepared ?? Boolean(stage && !stage.includes("扫描")));
  const coversActive = stage.includes("封面") && confirmed === 1;
  const videoDone = confirmed > 1 || (total > 0 && observedEpisodes >= total);
  const subsections = [
    { key: "scan", label: material?.preparation ?? "扫描素材", Icon: SearchIcon, done: scanned, active: !scanned },
    ...(hasCovers || coversActive ? [{ key: "covers", label: "整理封面", Icon: FileTextIcon, done: !coversActive && (observedEpisodes > 0 || confirmed > 1 || stage.includes("转存视频")), active: coversActive }] : []),
    { key: "videos", label: material?.action ?? "转存视频", Icon: PlayIcon, done: videoDone, active: scanned && !coversActive && !videoDone },
  ];
  const failureSummary = detail?.split(/\r?\n/)[0]?.replace(/^Error:\s*/, "")
    .split(/[；;]\s*(?:errno|request_id|requestId)\s*=/)[0]?.trim();
  const hasFailureDetails = Boolean(detail && (detail.includes("\n") || detail.length > 160
    || /[；;]\s*(?:errno|request_id|requestId)\s*=/.test(detail)));

  return (
    <div ref={container} className="relative space-y-4 [--transfer-progress:#218358] dark:[--transfer-progress:#3dd68c]" data-transfer-progress>
      <div className={cn("flex items-start justify-between gap-4", !plain && "border-b border-border/60 pb-4")}>
        <div className="min-w-0 space-y-1.5 pt-0.5">
          <h2 className="break-words text-sm font-medium leading-5">{title}</h2>
          <p className="text-xs leading-5 text-muted-foreground">
            {subtitle}
          </p>
        </div>
        <motion.span ref={destination} role="progressbar" aria-label="任务总进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={actualPercent}
          aria-valuetext={`${phase}，已完成 ${confirmed} / ${steps.length} 步，视频 ${observedEpisodes}/${total} ${unit}`} title={`${phase}，${actualPercent}%，视频 ${observedEpisodes}/${total} ${unit}`}
          initial={false} animate={{ scale: failed && !reducedMotion ? [1, 0.94, 1] : 1 }}
          transition={{ duration: reducedMotion ? 0 : 0.4, ease: "easeOut" }}
          className="relative flex size-12 shrink-0 items-center justify-center text-[var(--transfer-progress)]">
          <svg viewBox="0 0 64 64" className="absolute inset-0 size-full" fill="none" aria-hidden="true">
            {steps.map((label, index) => (
              <g key={label} data-progress-segment={index} data-progress-fill={segmentFill(index)}>
                <path d={segment(index)} stroke="currentColor" strokeWidth="5" strokeLinecap="round"
                  className={cn(index === confirmed && !failed ? "opacity-20" : "text-border/80")} />
                {failed && index === confirmed && (
                  <motion.path key={`failed-${index}`} d={segment(index)} stroke="currentColor" strokeWidth="5" strokeLinecap="round"
                    pathLength="1" strokeDasharray="0.035 0.09" className="text-destructive" data-failed-segment
                    initial={{ opacity: reducedMotion ? 0.7 : 0 }} animate={{ opacity: reducedMotion ? 0.7 : [0.2, 0.95, 0.7] }}
                    transition={{ duration: reducedMotion ? 0 : 0.6, times: [0, 0.45, 1], ease: "easeOut" }} />
                )}
                <motion.path d={segment(index)} stroke="currentColor" strokeWidth="5" strokeLinecap="round" pathLength="1" strokeDasharray="1"
                  initial={false} animate={{ strokeDashoffset: 1 - segmentFill(index), opacity: segmentFill(index) > 0 ? 1 : 0 }}
                  transition={{ duration: reducedMotion ? 0 : 0.36, ease: [0.16, 1, 0.3, 1] }} />
              </g>
            ))}
            {failed && !reducedMotion && <motion.circle key={`failure-pulse-${confirmed}`} data-failure-pulse cx="32" cy="32" r="25" fill="none" stroke="currentColor" className="text-destructive"
              initial={{ opacity: 0.4, strokeWidth: 2 }} animate={{ opacity: 0, r: 31, strokeWidth: 0 }} transition={{ duration: 0.65, ease: "easeOut" }} />}
          </svg>
          {allDone ? <motion.span initial={reducedMotion ? false : { opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} transition={{ duration: 0.25 }}><CheckIcon aria-hidden="true" className="size-4" /></motion.span>
            : failed ? <motion.span key="failure-icon" initial={reducedMotion ? false : { scale: 0.85, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ duration: 0.25 }}>
              <CircleAlertIcon aria-hidden="true" className="size-4 text-destructive" />
            </motion.span>
            : <span aria-hidden="true" className="text-xs font-medium tabular-nums text-foreground">{percent}<span className="font-normal text-muted-foreground">%</span></span>}
        </motion.span>
      </div>
      <ol aria-label="任务步骤" className="space-y-2.5">
        {steps.map((label, index) => {
          const done = index < confirmed;
          const active = !idle && index === confirmed;
          const error = active && failed;
          const Icon = done ? CheckCircleIcon : error ? CircleAlertIcon : active && processing ? CircleDashedIcon : active ? StopCircleIcon : CircleIcon;
          return (
            <Marker key={label} render={<li />} aria-current={active ? "step" : undefined} data-transfer-step={index}
              className={cn("items-start text-xs leading-5", active && "font-medium text-foreground")}>
              <MarkerIcon className="mt-0.5">
                <span ref={element => { sources.current[index] = element; }} className="flex size-4 items-center justify-center">
                  <motion.span initial={false} animate={{ opacity: flight?.kind === "step" && flight.step === index ? 0 : 1,
                    x: error && !reducedMotion ? [0, -2, 2, -1, 0] : 0 }}
                    transition={{ opacity: { duration: reducedMotion ? 0 : 0.16 }, x: { duration: reducedMotion ? 0 : 0.34 } }} className="flex size-4 items-center justify-center">
                    <Icon style={{ animationDuration: "2s" }} className={cn("size-4 motion-reduce:animate-none", done && successColor, error && "text-destructive",
                      active && processing && !error && "motion-safe:animate-spin")} />
                  </motion.span>
                </span>
              </MarkerIcon>
              <MarkerContent className="flex-1">
                <span className={active ? shimmer : undefined}>{label}</span>
                {index === 1 && (active || done) && (
                  <span role="list" aria-label="素材处理子步骤" className="mt-2 block space-y-2 font-normal">
                    {subsections.map(item => {
                      const subActive = active && item.active;
                      const subError = subActive && failed;
                      const SubIcon = subError ? CircleAlertIcon : item.done ? CheckCircleIcon : subActive && processing ? CircleDashedIcon : subActive ? StopCircleIcon : item.Icon;
                      return <Marker key={item.key} render={<span role="listitem" />} data-material-substep={item.key} className="items-center text-xs leading-5">
                        <MarkerIcon>
                          <span ref={item.key === "videos" ? videoSource : undefined} className="flex size-4 items-center justify-center">
                            <motion.span initial={false} animate={{ opacity: item.key === "videos" && flight?.kind === "episodes" ? 0 : 1 }} transition={{ duration: reducedMotion ? 0 : 0.15 }}>
                              <SubIcon style={{ animationDuration: "2s" }} className={cn("size-3.5 motion-reduce:animate-none", item.done && successColor, subError && "text-destructive",
                                subActive && processing && !subError && !item.done && "motion-safe:animate-spin")} />
                            </motion.span>
                          </span>
                        </MarkerIcon>
                        <MarkerContent className="flex-1">{item.label}</MarkerContent>
                        {item.key === "videos" && total > 0 && <span className="tabular-nums">{episodes} / {total} {unit}</span>}
                      </Marker>;
                    })}
                  </span>
                )}
                {active && !failed && detail && detail !== label && detail !== `正在${label}` && (material || index !== 1 || !/扫描|转存视频|封面/.test(detail)) && <span role="status" className="mt-0.5 block break-words font-normal text-muted-foreground"><span className={shimmer}>{detail}</span></span>}
              </MarkerContent>
              <span className={cn("shrink-0 font-normal", error && "text-destructive", active && shimmer)}>
                {done ? "已完成" : error ? "失败" : active ? processing ? "进行中" : "已暂停" : failed ? "未执行" : "待处理"}
              </span>
            </Marker>
          );
        })}
      </ol>
      <AnimatePresence initial={false}>
        {failed && <motion.div key="failure-detail" role="alert" data-transfer-failure
          initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}
          transition={{ duration: reducedMotion ? 0 : 0.25, ease: [0.16, 1, 0.3, 1] }} className="overflow-hidden text-xs">
          <div className={cn("space-y-2", !plain && "border-t border-border/60 pt-3")}>
            <p className="leading-5 text-muted-foreground">停在{steps[confirmed] ? `“${steps[confirmed]}”` : "当前步骤"}，进度 {percent}%</p>
            <p className="break-words leading-5 text-destructive">{failureSummary || "处理未完成，请稍后重试"}</p>
            {hasFailureDetails && <details className="text-muted-foreground">
              <summary className="w-fit cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">查看详情</summary>
              <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-sans text-xs leading-5">{formatErrorMessageLayout(detail ?? "")}</pre>
            </details>}
          </div>
        </motion.div>}
      </AnimatePresence>
      {flight && !reducedMotion && <CompletionFlight key={flight.id} flight={flight} onArrive={arrived} />}
    </div>
  );
}
