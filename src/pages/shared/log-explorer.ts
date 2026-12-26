import type { AutomationLogEntry, AutomationLogLevel } from "@/platforms/app-runtime/log-service";

export type ViewerEntry = AutomationLogEntry & { viewerId: number };
export type LevelFilter = "all" | AutomationLogLevel;
export const levels = ["info", "warn", "error", "debug"] as const;
export const levelLabels = {
  all: "全部",
  debug: "调试",
  info: "信息",
  warn: "警告",
  error: "错误",
};

const searchCache = new WeakMap<ViewerEntry, string>();
function searchableText(entry: ViewerEntry) {
  let text = searchCache.get(entry);
  if (text === undefined) {
    text = [
      entry.message,
      entry.scope,
      entry.platform,
      entry.pid,
      entry.error?.code,
      entry.error?.summary,
      entry.error?.stage,
      entry.error?.codes?.join(" "),
      JSON.stringify(entry.context),
      JSON.stringify(entry.details),
    ]
      .join(" ")
      .toLowerCase();
    searchCache.set(entry, text);
  }
  return text;
}

function emptyCounts() {
  return { all: 0, info: 0, warn: 0, error: 0, debug: 0 };
}

export function filterLogs(
  entries: ViewerEntry[],
  query: string,
  level: LevelFilter | string[],
  source: string | string[],
) {
  const counts = emptyCounts();
  const selectedSources = typeof source === "string" ? (source ? [source] : []) : source;
  const selectedLevels = typeof level === "string" ? (level === "all" ? [] : [level]) : level;
  const sources = new Set(selectedSources);
  const matches: ViewerEntry[] = [];
  for (const entry of entries) {
    if (entry.scope) sources.add(entry.scope);
    if (selectedSources.length && !selectedSources.includes(entry.scope ?? "")) continue;
    if (query && !searchableText(entry).includes(query)) continue;
    counts.all++;
    counts[entry.level]++;
    if (!selectedLevels.length || selectedLevels.includes(entry.level)) matches.push(entry);
  }
  return { counts, matches, sources: [...sources].sort() };
}

export function clock(ms: number) {
  const date = new Date(ms);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

// Keep the right edge at the newest event. All buckets have the same time span.
export function logTimeline(entries: ViewerEntry[]) {
  let start = Infinity,
    end = -Infinity;
  const times = entries.map((entry) => Date.parse(entry.time));
  for (const ms of times) {
    if (!Number.isFinite(ms)) continue;
    start = Math.min(start, ms);
    end = Math.max(end, ms);
  }
  if (!Number.isFinite(end)) return null;
  const size = 80;
  const until = Math.floor(end / 1000) * 1000 + 1000;
  const step = Math.ceil((until - start) / size / 1000) * 1000;
  const from = until - size * step;
  const bars = Array.from({ length: size }, (_, i) => ({
    time: from + i * step,
    counts: emptyCounts(),
    first: -1,
    error: -1,
  }));
  let peak = 0;
  times.forEach((time, index) => {
    if (!Number.isFinite(time)) return;
    const bar = bars[Math.floor((time - from) / step)];
    const level = entries[index].level;
    if (bar.first < 0) bar.first = index;
    if (level === "error" && bar.error < 0) bar.error = index;
    bar.counts[level]++;
    peak = Math.max(peak, ++bar.counts.all);
  });
  return { bars, peak, from, until, step };
}
