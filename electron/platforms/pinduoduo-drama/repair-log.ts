import { createAutomationLogger } from "@dramabridge/automation-logging";
import { dailyLogFile } from "@dramabridge/file-utils";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";

type Fields = Record<string, unknown>;
type Level = "info" | "warn" | "error";
const filename = /^repair-\d{4}-\d\d-\d\d-\d{5}\.jsonl$/;
const keys = new Set(("action source trace durationMs accountKey topic title position feedId newId stage state phase " +
  "page expected reported note reason matched count missing positions waiting ready hold auditStatus bound rejected approved blocked " +
  "running busy retrying blockedAccounts total handedOff orderSize error code verified attempts from elapsedMs " +
  "recoveryState coverNote recoveryNote dramaAuditReason").split(" "));

function clean(value: string) {
  return value.slice(0, 2000).split(/[\r\n]/)[0]!
    .replace(/https?:\/\/\S+/gi, "[地址]")
    .replace(/(?:[a-z]:\\|\\\\|\/(?:home|Users)\/).*/i, "[路径]")
    .replace(/(?:cookie|authorization|bearer|password|passwd|token|secret|api[_-]?key|app[_-]?id|提取码|验证码|密码|密钥|签名).*/i, "[敏感信息]")
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, "[手机号]").slice(0, 480);
}

// Only project flat diagnostic fields. Never serialize requests, responses or Error objects.
function fields(raw: Fields) {
  const result: Fields = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!keys.has(key)) continue;
    if (key === "accountKey") {
      if (typeof value === "string" && /^[a-f\d]{64}$/i.test(value)) result[key] = value.slice(0, 10);
    } else if (typeof value === "string") result[key] = clean(value);
    else if (typeof value === "number" || typeof value === "boolean") result[key] = value;
    else if (Array.isArray(value)) result[key] = value.filter(Number.isSafeInteger).slice(0, 300);
  }
  return result;
}

export class RepairLog {
  private context = new AsyncLocalStorage<Fields>();
  private live?: { path: string; days: number; logger: ReturnType<typeof createAutomationLogger> };
  private file = "";
  private day = "";
  private size = 0;
  private failed = false;
  constructor(private config: () => { dir: string; days: number; platformDir?: string },
    private report: () => void, private limit = 2 * 1024 * 1024) {}

  private rotate(dir: string, days: number, day: string) {
    mkdirSync(dir, { recursive: true });
    const files = readdirSync(dir).filter(name => filename.test(name)).sort();
    const last = files[files.length - 1];
    let index = last?.startsWith("repair-" + day) ? Number(last.slice(-11, -6)) : 0;
    const path = () => join(dir, "repair-" + day + "-" + String(index).padStart(5, "0") + ".jsonl");
    let size = index ? statSync(path()).size : 0;
    if (!index || size >= this.limit) { index++; size = 0; }
    const cutoff = Date.parse(day) - (Math.max(1, days) - 1) * 86400000;
    for (const [i, name] of files.entries()) {
      if (join(dir, name) !== path() && (Date.parse(name.slice(7, 17)) < cutoff || i < files.length - 30))
        unlinkSync(join(dir, name));
    }
    this.file = path();
    this.size = size;
    this.day = day;
  }

  write(event: string, data: Fields = {}, level: Level = "info") {
    try {
      const { dir, days, platformDir } = this.context.getStore()?.destination as ReturnType<typeof this.config> ?? this.config();
      const now = new Date();
      const message = clean(event);
      const details = { ...fields(this.context.getStore() ?? {}), ...fields(data) };
      if (platformDir) {
        try {
          const path = dailyLogFile(platformDir, now);
          if (this.live?.path !== path || this.live.days !== days) {
            this.live = { path, days, logger: createAutomationLogger({
              platform: "pinduoduo-drama", scope: "改剧", logFilePath: path, retentionDays: days, console: false,
            }) };
          }
          const summary = [
            details.title || (details.topic && "短剧 " + details.topic),
            details.position && "第 " + details.position + " 集",
            details.action,
            details.page && "第 " + details.page + " 页",
            Array.isArray(details.missing) && details.missing.length && "缺集 " + details.missing.join("、"),
            details.error || details.note || details.hold,
          ].filter(Boolean).join(" · ");
          this.live.logger[level](summary ? message + " · " + summary : message, details);
        } catch { this.report(); }
      }
      const day = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
      if (this.day !== day || this.size >= this.limit || dirname(this.file) !== dir)
        this.rotate(dir, days, day);
      const line = JSON.stringify({ time: now.toISOString(), level, event: message, ...details }) + "\n";
      appendFileSync(this.file, line, "utf8");
      this.size += Buffer.byteLength(line);
      this.failed = false;
    } catch {
      this.file = "";
      if (!this.failed) {
        this.failed = true;
        try { this.report(); } catch { /* Diagnostics cannot interrupt repairs. */ }
      }
    }
  }

  failure(event: string, error: unknown, extra: Fields = {}) {
    this.write(event, { ...extra, error: error instanceof Error ? error.message : String(error),
      code: error instanceof Error && "code" in error ? error.code : undefined }, "error");
  }

  // Timers may inherit the trace of the startup or handoff command.
  background<T>(task: () => T) {
    let destination;
    try { destination = this.config(); } catch { /* Report through write(). */ }
    return this.context.run({ destination, source: "后台" }, task);
  }

  run<T extends Fields>(source: string, command: Fields, task: () => Promise<T>) {
    const start = Date.now();
    const target = command.target as Fields | undefined;
    let destination;
    try { destination = this.config(); } catch { /* Report through write(). */ }
    const context = { destination, action: command.action, source, trace: randomUUID().slice(0, 12), accountKey: command.accountKey,
      topic: command.topic ?? target?.topic, title: command.title ?? target?.title, position: command.position,
      positions: command.positions, feedId: command.feedId };
    return this.context.run(context, async () => {
      this.write("收到任务");
      try {
        const result = await task();
        const rows = Array.isArray(result.results) ? result.results : [];
        for (const row of rows) if (row?.stage || row?.note) this.write("分集结果", row, row.note ? "warn" : "info");
        this.write("操作结束", { ...result, orderSize: Array.isArray(result.order) ? result.order.length : undefined,
          durationMs: Date.now() - start }, result.note || result.state === "failed" ? "warn" : "info");
        return result;
      } catch (error) {
        this.failure("操作失败", error, { durationMs: Date.now() - start });
        throw error;
      }
    });
  }

  async recent({ query, level, limit }: Fields) {
    const { dir } = this.config();
    mkdirSync(dir, { recursive: true });
    const files = readdirSync(dir).filter(name => filename.test(name)).sort().reverse();
    const term = typeof query === "string" ? query.trim().toLowerCase() : "";
    const max = typeof limit === "number" && Number.isInteger(limit) ? Math.max(1, Math.min(limit, 300)) : 100;
    const rows = [];
    for (const name of files.slice(0, 3)) {
      for (const line of (await readFile(join(dir, name), "utf8")).split("\n").reverse()) {
        if (!line || !line.toLowerCase().includes(term)) continue;
        try {
          const row = JSON.parse(line);
          if (typeof row?.time !== "string" || typeof row.event !== "string" ||
              !["info", "warn", "error"].includes(row.level) || (level && level !== row.level)) continue;
          rows.push(row);
          if (rows.length >= max) return { rows };
        } catch { /* Ignore an interrupted last write. */ }
      }
    }
    return { rows };
  }
}
