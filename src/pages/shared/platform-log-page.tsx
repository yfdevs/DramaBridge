import { useLocation } from "react-router-dom";
import { StateView } from "@/components/ui/state-view";
import { Skeleton } from "@/components/ui/skeleton";
import { FilterSearchField, FilterToolbar } from "@/components/filter-controls";
import { managementTableClass } from "@/pages/shared/management-layout";
import {
  ActivityIcon,
  ArrowDownToLineIcon,
  BugIcon,
  ChartBarIcon,
  CircleAlertIcon,
  CloseIcon,
  DangerTriangleIcon,
  FileTerminalIcon,
  FolderOpenIcon,
  InfoIcon,
  ListArrowDownIcon,
  PanelRightOpenIcon,
  PauseCircleLinearIcon,
  PlayCircleLinearIcon,
  RefreshIcon,
  TrashIcon,
  UndoIcon,
  type SolarIcon,
} from "@/components/ui/solar-icons";
import { CodeBlockCopyButton } from "@/components/ui/code-block";
import {
  clock,
  filterLogs,
  levelLabels,
  levels,
  logTimeline,
  type LevelFilter,
  type ViewerEntry,
} from "./log-explorer";
import {
  memo,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { toast } from "@/components/ui/notifications";

import { useWorkspacePageActive, WorkspaceActions } from "@/components/workspace-toolbar";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { CodeOutput } from "@/components/code-output";
import { ListFilterSelect } from "@/components/list-filter-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { PlatformId } from "@/config/navigation";
import { cn } from "@/lib/utils";
import { openAppPlatformLogs } from "@/platforms/app-runtime/service";
import {
  clearPlatformLog,
  subscribeToPlatformLogs,
  type AutomationLogEntry,
} from "@/platforms/app-runtime/log-service";

type ViewerStatus = "connecting" | "live" | "waiting" | "error";

const MAX_VISIBLE_ENTRIES = 5_000;
const APPEND_BATCH_INTERVAL_MS = 120;
function appendEntries(current: ViewerEntry[], next: ViewerEntry[]) {
  return [...current, ...next].slice(-MAX_VISIBLE_ENTRIES);
}

const levelIcons = {
  info: InfoIcon,
  warn: DangerTriangleIcon,
  error: CircleAlertIcon,
  debug: BugIcon,
};

function LogAction({
  icon: Icon,
  label,
  hint = label,
  pressed,
  disabled,
  onClick,
  destructive,
}: {
  icon: SolarIcon;
  label: string;
  hint?: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  destructive?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={label}
            aria-pressed={pressed}
            className={cn(
              "text-muted-foreground aria-pressed:bg-muted aria-pressed:text-primary",
              destructive && "hover:bg-destructive/10 hover:text-destructive",
            )}
            disabled={disabled}
            onClick={onClick}
          />
        }
      >
        <Icon />
      </TooltipTrigger>
      <TooltipContent side="bottom" align="end" sideOffset={8}>
        {hint}
      </TooltipContent>
    </Tooltip>
  );
}

function Level({ entry }: { entry: ViewerEntry }) {
  const Icon = levelIcons[entry.level];
  return (
    <span className="log-level" data-level={entry.level}>
      <Icon size={15} />
      {levelLabels[entry.level]}
    </span>
  );
}

function sourceLabel(scope: string, platform: string) {
  return scope.startsWith(platform + ":") ? scope.slice(platform.length + 1) : scope;
}

function Highlight({ text, query }: { text: string; query: string }) {
  const index = query ? text.toLowerCase().indexOf(query) : -1;
  if (index === -1) return text;
  return (
    <>
      {text.slice(0, index)}
      <mark className="rounded-xs bg-amber-400/35 text-inherit">
        {text.slice(index, index + query.length)}
      </mark>
      {text.slice(index + query.length)}
    </>
  );
}

const LogRow = memo(function LogRow({
  entry,
  active,
  query,
  onSelect,
}: {
  entry: ViewerEntry;
  active: boolean;
  query: string;
  onSelect: (entry: ViewerEntry) => void;
}) {
  const ms = Date.parse(entry.time);
  return (
    <button
      type="button"
      className="log-event"
      data-level={entry.level}
      data-active={active || undefined}
      aria-pressed={active}
      onClick={() => onSelect(entry)}
    >
      <time
        dateTime={entry.time}
        title={entry.time}
        className="truncate font-mono text-xs text-muted-foreground"
      >
        {Number.isFinite(ms) ? (
          <>
            {clock(ms)}
            <span className="log-ms">.{String(ms % 1000).padStart(3, "0")}</span>
          </>
        ) : (
          entry.time
        )}
      </time>
      <Level entry={entry} />
      <span className="log-source" title={entry.scope}>
        <Highlight text={sourceLabel(entry.scope, entry.platform) || ""} query={query} />
      </span>
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate">
          <Highlight text={entry.message || entry.error?.summary || ""} query={query} />
        </span>
        {entry.error?.code && (
          <code className="max-w-[35%] truncate text-[11px] text-(--log-error)">
            <Highlight text={entry.error.code} query={query} />
          </code>
        )}
      </span>
      <PanelRightOpenIcon className="log-open size-4" />
    </button>
  );
});

function LogDetails({ entry, onClose }: { entry: ViewerEntry; onClose: () => void }) {
  const { viewerId: _, ...record } = entry;
  const { context, details, error } = record;
  const date = new Date(entry.time);
  const timestamp = Number.isFinite(date.getTime())
    ? `${date.toLocaleDateString("sv-SE")} ${clock(date.getTime())}.${String(date.getMilliseconds()).padStart(3, "0")}`
    : entry.time;
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    close.current?.focus({ preventScroll: true });
    return () => {
      if (
        previous instanceof HTMLElement &&
        previous.isConnected &&
        document.activeElement === document.body
      )
        previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <aside className="log-inspector" aria-label="日志详情">
      <div className="flex h-10 shrink-0 items-center gap-1 border-b pr-2 pl-4">
        <FileTerminalIcon className="mr-1 size-4 text-muted-foreground" />
        <strong className="mr-auto text-[13px] font-medium">日志详情</strong>
        <CodeBlockCopyButton
          value={JSON.stringify(record, null, 2)}
          aria-label="复制完整日志"
          title="复制完整日志"
        />
        <Button ref={close} size="icon-xs" variant="ghost" onClick={onClose} aria-label="关闭详情">
          <CloseIcon />
        </Button>
      </div>
      <div className="min-h-0 space-y-4 overflow-auto p-4 text-xs select-text [overflow-wrap:anywhere]">
        <Level entry={entry} />
        <p className="text-[13px] leading-6 whitespace-pre-wrap">{entry.message}</p>
        {error && (
          <div className="space-y-1.5 rounded-md bg-(--log-error-bg) p-3 text-(--log-error)">
            {error.code && <code className="font-semibold">{error.code}</code>}
            <p className="leading-5 whitespace-pre-wrap">{error.summary}</p>
            {error.codes && error.codes.length > 1 && (
              <code className="block">{error.codes.join(" → ")}</code>
            )}
          </div>
        )}
        <dl className="grid grid-cols-[4em_minmax(0,1fr)] gap-2.5 border-y py-3 [&_dd]:font-mono [&_dt]:text-muted-foreground">
          <dt>时间</dt>
          <dd title={entry.time}>{timestamp}</dd>
          <dt>来源</dt>
          <dd>{entry.scope}</dd>
          <dt>进程</dt>
          <dd>{entry.pid}</dd>
          {error?.stage && (
            <>
              <dt>阶段</dt>
              <dd>{error.stage}</dd>
            </>
          )}
        </dl>
        {context && <CodeOutput title="上下文" value={JSON.stringify(context, null, 2)} />}
        {details && <CodeOutput title="详细数据" value={JSON.stringify(details, null, 2)} />}
      </div>
    </aside>
  );
}

function Timeline({
  entries,
  onJump,
}: {
  entries: ViewerEntry[];
  onJump: (index: number) => void;
}) {
  const timeline = useMemo(() => logTimeline(entries), [entries]);
  const [hover, setHover] = useState<number | null>(null);
  if (!timeline) return null;
  const { bars, from, until, peak, step } = timeline;
  const firstBar = bars.findIndex((bar) => bar.first >= 0);
  const current = hover === null ? undefined : bars[hover];
  return (
    <div className="log-timeline" role="group" aria-label="日志时间分布">
      <div className="log-bars" onMouseLeave={() => setHover(null)}>
        {bars.map(({ time, counts, first, error }, index) => (
          <button
            type="button"
            key={index}
            disabled={first < 0}
            tabIndex={index === firstBar ? 0 : -1}
            aria-label={`${clock(time)}，${counts.all} 条，${counts.error} 个错误`}
            onMouseEnter={() => setHover(index)}
            onFocus={() => setHover(index)}
            onBlur={() => setHover(null)}
            onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
              event.preventDefault();
              const offset = event.key === "ArrowLeft" ? -1 : 1;
              let target = index + offset;
              while (bars[target]?.first === -1) target += offset;
              const node = event.currentTarget.parentElement?.children[target];
              if (node instanceof HTMLButtonElement) node.focus();
            }}
            onClick={() => {
              setHover(null);
              onJump(error >= 0 ? error : first);
            }}
          >
            <span style={{ height: (counts.all / peak) * 100 + "%" }}>
              {levels.map(
                (level) =>
                  counts[level] > 0 && (
                    <i key={level} data-level={level} style={{ flexGrow: counts[level] }} />
                  ),
              )}
            </span>
          </button>
        ))}
      </div>
      <div className="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-muted-foreground">
        {[0, 1, 2, 3, 4].map((i) => (
          <span key={i}>{clock(from + (i * (until - from)) / 4)}</span>
        ))}
      </div>
      {current && hover !== null && current.first >= 0 && (
        <div
          className="pointer-events-none absolute top-full z-10 -mt-4 -translate-x-1/2 rounded-md bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md ring-1 ring-foreground/10"
          style={{
            left: `clamp(105px, ${((hover + 0.5) * 100) / bars.length}%, calc(100% - 105px))`,
          }}
        >
          <div className="flex gap-4">
            <span className="font-mono">
              {clock(current.time)} – {clock(current.time + step)}
            </span>
            {current.counts.all} 条
          </div>
          <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-1">
            {levels.map(
              (l) =>
                current.counts[l] > 0 && (
                  <span key={l} className="log-level" data-level={l}>
                    {levelLabels[l]} {current.counts[l]}
                  </span>
                ),
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function LogSkeleton() {
  return (
    <div role="status" aria-label="正在读取日志">
      {Array.from({ length: 18 }, (_, i) => (
        <div key={i} className="log-event" aria-hidden="true">
          <Skeleton className="h-2.5 w-4/5" />
          <Skeleton className="h-3 w-9" />
          <Skeleton className="log-source h-3 w-14" />
          <Skeleton className={cn("h-2.5 max-w-96", i % 2 ? "w-2/5" : "w-3/5")} />
        </div>
      ))}
    </div>
  );
}

function PlatformLogViewer({ platform }: { platform: PlatformId }) {
  const [entries, setEntries] = useState<ViewerEntry[]>([]);
  const [reconnect, setReconnect] = useState(0);
  const [status, setStatus] = useState<ViewerStatus>("connecting");
  const [statusMessage, setStatusMessage] = useState("正在连接日志流…");
  const [filePath, setFilePath] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState<LevelFilter>("all");
  const [paused, setPaused] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [follow, setFollow] = useState(true);
  const [selected, setSelected] = useState<ViewerEntry | null>(null);
  const initialSource = useLocation().state?.logSource;
  const [source, setSource] = useState<string>(typeof initialSource === "string" ? initialSource : "");
  const [showChart, setShowChart] = useState(true);
  const [jumpId, setJumpId] = useState<number | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const deferredQuery = useDeferredValue(query.trim().toLowerCase());
  const currentFileName = filePath?.split(/[\\/]/).pop() ?? "尚未生成日志文件";
  const sequence = useRef(0);
  const pausedRef = useRef(false);
  const pendingRef = useRef<ViewerEntry[]>([]);
  const appendBufferRef = useRef<ViewerEntry[]>([]);
  const appendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const pointerScrollingRef = useRef(false);

  const identify = useCallback(
    (items: AutomationLogEntry[]) =>
      items.map((entry) => ({ ...entry, viewerId: ++sequence.current })),
    [],
  );

  const cancelAppendBatch = useCallback(() => {
    if (appendTimerRef.current !== null) clearTimeout(appendTimerRef.current);
    appendTimerRef.current = null;
    appendBufferRef.current = [];
  }, []);

  const flushAppendBatch = useCallback(() => {
    if (appendTimerRef.current !== null) clearTimeout(appendTimerRef.current);
    appendTimerRef.current = null;
    const batch = appendBufferRef.current;
    appendBufferRef.current = [];
    if (batch.length === 0) return;
    startTransition(() => {
      setEntries((current) => appendEntries(current, batch));
    });
  }, []);

  const queueAppendBatch = useCallback(
    (items: ViewerEntry[]) => {
      appendBufferRef.current.push(...items);
      if (appendTimerRef.current !== null) return;
      appendTimerRef.current = setTimeout(flushAppendBatch, APPEND_BATCH_INTERVAL_MS);
    },
    [flushAppendBatch],
  );

  useEffect(() => {
    setStatus("connecting");
    setStatusMessage("正在连接日志流…");
    const unsubscribe = subscribeToPlatformLogs(platform, {
      onData(event) {
        if (event.type === "snapshot") {
          cancelAppendBatch();
          pendingRef.current = [];
          setPendingCount(0);
          setSelected(null);
          setJumpId(null);
          setEntries(identify(event.entries.slice(-MAX_VISIBLE_ENTRIES)));
          setFilePath(event.filePath);
          setStatus("live");
          setStatusMessage(event.filePath ? "实时监听中" : "等待日志文件");
          return;
        }
        if (event.type === "append") {
          const next = identify(event.entries);
          setFilePath(event.filePath);
          setStatus("live");
          setStatusMessage("实时监听中");
          if (pausedRef.current) {
            pendingRef.current = appendEntries(pendingRef.current, next);
            setPendingCount(pendingRef.current.length);
          } else {
            queueAppendBatch(next);
          }
          return;
        }
        if (event.type === "reset") {
          cancelAppendBatch();
          pendingRef.current = [];
          setPendingCount(0);
          setSelected(null);
          setJumpId(null);
          setEntries([]);
          setFilePath(event.filePath);
          setStatus("live");
          setStatusMessage("日志已清空，等待新日志");
          return;
        }
        if (event.type === "waiting") {
          setStatus("waiting");
          setStatusMessage(event.message);
          return;
        }
        setStatus("error");
        setStatusMessage(event.message);
      },
      onError(message) {
        setStatus("error");
        setStatusMessage(message);
      },
    });
    return () => {
      unsubscribe();
      cancelAppendBatch();
    };
  }, [cancelAppendBatch, identify, platform, queueAppendBatch, reconnect]);

  const {
    matches: filteredEntries,
    counts,
    sources,
  } = useMemo(
    () => filterLogs(entries, deferredQuery, level, source),
    [entries, deferredQuery, level, source],
  );
  const resetFilters = () => {
    setQuery("");
    setLevel("all");
    setSource("");
  };
  useEffect(() => {
    setSelected(null);
    setJumpId(null);
  }, [level, source, deferredQuery]);
  const closeDetails = useCallback(() => setSelected(null), []);
  const selectEntry = useCallback((entry: ViewerEntry) => {
    setFollow(false);
    setJumpId(null);
    setSelected((current) => (current === entry ? null : entry));
  }, []);
  const jumpTo = (index: number) => {
    setFollow(false);
    setSelected(null);
    setJumpId(filteredEntries[index].viewerId);
    virtuosoRef.current?.scrollToIndex({ index, align: "center" });
  };
  useEffect(() => {
    if (!follow || paused || !filteredEntries.length) return;
    const frame = requestAnimationFrame(() =>
      virtuosoRef.current?.scrollTo({ top: Number.MAX_SAFE_INTEGER, behavior: "auto" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [follow, paused, filteredEntries, showChart]);
  const followLatest = () => {
    setSelected(null);
    if (pausedRef.current) togglePaused();
    setJumpId(null);
    setFollow(true);
    requestAnimationFrame(() =>
      virtuosoRef.current?.scrollTo({ top: Number.MAX_SAFE_INTEGER, behavior: "auto" }),
    );
  };

  const togglePaused = () => {
    if (pausedRef.current) {
      const pending = pendingRef.current;
      pendingRef.current = [];
      pausedRef.current = false;
      setPaused(false);
      setPendingCount(0);
      if (pending.length > 0) {
        startTransition(() => {
          setEntries((current) => appendEntries(current, pending));
        });
      }
      return;
    }
    flushAppendBatch();
    pausedRef.current = true;
    setPaused(true);
  };

  const clearLog = async () => {
    setClearing(true);
    try {
      const result = await clearPlatformLog(platform);
      setConfirmClear(false);
      if (!result.cleared) {
        toast.info("暂无可清空的日志文件");
        return;
      }
      pendingRef.current = [];
      cancelAppendBatch();
      setPendingCount(0);
      setSelected(null);
      setEntries([]);
      toast.success("日志已清空，继续接收新日志");
    } catch (error) {
      toast.error("清理日志失败", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setClearing(false);
    }
  };

  const openFolder = async () => {
    try {
      await openAppPlatformLogs(platform);
    } catch (error) {
      toast.error("无法打开日志目录", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <main
      className={cn(
        managementTableClass,
        "platform-log-viewer h-full overflow-hidden",
        platform === "youtube-drama" && "youtube-theme",
      )}
    >
      <WorkspaceActions label="日志操作">
        <div className="flex items-center gap-0.5">
          <LogAction
            icon={paused ? PlayCircleLinearIcon : PauseCircleLinearIcon}
            label={paused ? "继续刷新日志" : "暂停刷新日志"}
            hint={paused && pendingCount ? `继续刷新，${pendingCount} 条待更新` : undefined}
            pressed={paused}
            onClick={togglePaused}
          />
          <LogAction
            icon={ListArrowDownIcon}
            label="跟随最新日志"
            pressed={follow && !paused}
            hint={follow && !paused ? "停止跟随" : "跟随最新日志"}
            onClick={() => (follow && !paused ? setFollow(false) : followLatest())}
          />
          <LogAction
            icon={ChartBarIcon}
            label="显示时间分布"
            pressed={showChart}
            hint={showChart ? "收起时间分布" : "显示时间分布"}
            onClick={() => setShowChart((value) => !value)}
          />
        </div>
        <span className="h-3.5 w-px bg-border" aria-hidden="true" />
        <div className="flex items-center gap-0.5">
          <LogAction
            icon={FolderOpenIcon}
            label="打开日志目录"
            onClick={() => void openFolder()}
          />
          <LogAction
            icon={TrashIcon}
            label="清理当前日志"
            disabled={clearing || !filePath}
            destructive
            onClick={() => setConfirmClear(true)}
          />
        </div>
      </WorkspaceActions>
      <FilterToolbar label="日志筛选" className="shrink-0 px-4 py-2">
        <FilterSearchField
          label="搜索日志"
          placeholder="搜索日志、账号或错误码"
          value={query}
          onChange={setQuery}
        />
        {(sources.length > 1 || source) && (
          <ListFilterSelect
            group={{
              key: "source",
              label: "来源",
              value: source,
              defaultValue: "",
              options: [
                { value: "", label: "全部" },
                ...(source && !sources.includes(source) ? [{ value: source, label: sourceLabel(source, platform) }] : []),
                ...sources.map((value) => ({ value, label: sourceLabel(value, platform) })),
              ],
              onChange: setSource,
            }}
          />
        )}
        <div className="log-levels" role="group" aria-label="日志级别">
          {(["all", ...levels] as const).map((item) => (
            <button
              key={item}
              type="button"
              data-level={item}
              aria-pressed={level === item}
              onClick={() => setLevel(item === level ? "all" : item)}
            >
              {item !== "all" && <i />}
              {levelLabels[item]}
              <span>{counts[item]}</span>
            </button>
          ))}
        </div>
        {(query || level !== "all" || source) && filteredEntries.length > 0 && (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="清除筛选"
            title="清除筛选"
            onClick={resetFilters}
          >
            <UndoIcon />
          </Button>
        )}
      </FilterToolbar>
      {showChart && filteredEntries.length > 0 && (
        <Timeline entries={filteredEntries} onJump={jumpTo} />
      )}
      <div
        className="relative flex min-h-0 flex-1 border-t"
        onKeyDown={(event) => {
          if (event.key === "Escape") closeDetails();
        }}
      >
        <section
          className="@container/stream relative min-h-0 min-w-0 flex-1 overflow-hidden"
          aria-label="日志内容"
          data-skeleton-transition
          onWheelCapture={(event) => {
            if (event.deltaY < 0) setFollow(false);
          }}
          onTouchMoveCapture={() => setFollow(false)}
          onPointerDownCapture={() => {
            pointerScrollingRef.current = true;
          }}
          onPointerCancelCapture={() => {
            pointerScrollingRef.current = false;
          }}
          onPointerUpCapture={() => {
            pointerScrollingRef.current = false;
          }}
          onKeyDownCapture={(event) => {
            if (["ArrowUp", "PageUp", "Home"].includes(event.key)) setFollow(false);
          }}
        >
          {filteredEntries.length > 0 ? (
            <Virtuoso
              ref={virtuosoRef}
              fixedItemHeight={34}
              initialTopMostItemIndex={follow ? { index: "LAST", align: "end" } : 0}
              data={filteredEntries}
              computeItemKey={(_index, entry) => entry.viewerId}
              atBottomThreshold={24}
              atBottomStateChange={(atBottom) => {
                if (!atBottom && pointerScrollingRef.current) setFollow(false);
              }}
              itemContent={(_index, entry) => (
                <LogRow
                  entry={entry}
                  active={(selected?.viewerId ?? jumpId) === entry.viewerId}
                  query={deferredQuery}
                  onSelect={selectEntry}
                />
              )}
            />
          ) : status === "connecting" && !entries.length ? (
            <LogSkeleton />
          ) : (
            <StateView
              className="h-full border-0"
              variant={
                entries.length
                  ? "search"
                  : status === "error"
                    ? "error"
                    : status === "waiting"
                      ? "pending"
                      : "logs"
              }
              title={
                entries.length
                  ? "没有匹配的日志"
                  : status === "error"
                    ? "日志连接失败"
                    : status === "waiting"
                      ? "等待日志"
                      : "暂无日志"
              }
              description={
                entries.length
                  ? "试试其他关键词或日志级别"
                  : status === "error"
                    ? "请检查平台服务后重新连接"
                    : "有新日志时会自动显示在这里"
              }
              action={
                entries.length ? (
                  <Button size="sm" variant="outline" onClick={resetFilters}>
                    <UndoIcon data-icon="inline-start" />
                    清除筛选
                  </Button>
                ) : status === "error" ? (
                  <Button size="sm" variant="outline" onClick={() => setReconnect((n) => n + 1)}>
                    <RefreshIcon />
                    重新连接
                  </Button>
                ) : null
              }
            />
          )}
        </section>
        {selected && <LogDetails key={selected.viewerId} entry={selected} onClose={closeDetails} />}
      </div>

      <footer className="flex h-8 min-w-0 shrink-0 items-center gap-3 border-t pr-16 pl-4 text-xs text-muted-foreground">
        <span role="status" className="flex min-w-0 items-center gap-2" title={statusMessage}>
          <ActivityIcon
            className="size-4 shrink-0"
            style={{
              color:
                status === "error"
                  ? "var(--log-error)"
                  : paused || status === "waiting"
                    ? "var(--log-warn)"
                    : status === "live"
                      ? "var(--log-ready)"
                      : "var(--log-info)",
            }}
          />
          <span className="truncate">
            {status === "live"
              ? paused
                ? pendingCount
                  ? `暂停 · ${pendingCount} 条待更新`
                  : "已暂停"
                : filePath
                  ? "实时接收中"
                  : "等待日志文件"
              : statusMessage}
          </span>
        </span>
        {status === "error" && entries.length > 0 && (
          <Button size="xs" variant="ghost" onClick={() => setReconnect((n) => n + 1)}>
            <RefreshIcon />
            重新连接
          </Button>
        )}
        {filePath && (
          <span
            className="hidden min-w-0 items-center gap-1.5 font-mono text-[11px] @min-[560px]:flex"
            title={filePath}
          >
            <FileTerminalIcon size={15} className="shrink-0" />
            <span className="truncate">{currentFileName}</span>
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {!follow && !paused && filteredEntries.length > 0 && (
            <Button size="xs" variant="secondary" onClick={followLatest}>
              <ArrowDownToLineIcon />
              回到最新
            </Button>
          )}
          <span className="tabular-nums">
            {filteredEntries.length !== entries.length && `${filteredEntries.length} / `}
            {entries.length} 条
          </span>
        </div>
      </footer>
      <AlertDialog open={confirmClear} onOpenChange={setConfirmClear}>
        <AlertDialogContent className={platform === "youtube-drama" ? "youtube-theme" : undefined}>
          <AlertDialogHeader>
            <AlertDialogTitle>清空当前日志文件？</AlertDialogTitle>
            <AlertDialogDescription>
              文件内容会被永久清空，但实时监听不会停止，后续产生的新日志仍会继续显示。其他平台和历史日期的日志不会受到影响
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={clearing}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={clearing}
              onClick={(event) => {
                event.preventDefault();
                void clearLog();
              }}
            >
              {clearing ? "清空中…" : "清空"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}

export function PlatformLogPage({ platform }: { platform: PlatformId }) {
  const active = useWorkspacePageActive();
  return active ? <PlatformLogViewer key={platform} platform={platform} /> : null;
}
