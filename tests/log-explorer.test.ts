/// <reference types="node" />
import assert from "node:assert/strict";
import test from "node:test";
import { filterLogs, logTimeline, type ViewerEntry } from "../src/pages/shared/log-explorer";

function log(ms: number, level: ViewerEntry["level"] = "info", scope = "upload"): ViewerEntry {
  return {
    viewerId: ms,
    version: 1,
    pid: 123,
    time: new Date(ms).toISOString(),
    level,
    scope,
    platform: "demo",
    message: "上传",
    context: { account: "Star" },
  };
}

test("source and search narrow the counts before applying a severity", () => {
  const error = {
    ...log(2, "error"),
    error: { stage: "auth", summary: "登录超时", codes: ["EXPIRED", "RETRY"] },
  };
  const entries = [log(1), error, log(3, "warn", "sync")];
  const result = filterLogs(entries, "star", "error", "upload");
  assert.deepEqual(result.matches, [error]);
  assert.deepEqual(result.counts, { all: 2, info: 1, error: 1, warn: 0, debug: 0 });
  assert.deepEqual(result.sources, ["sync", "upload"]);
  assert.deepEqual(filterLogs(entries, "retry", "all", "").matches, [error]);
  assert.deepEqual(filterLogs(entries, "123", "all", "").matches, entries);
  assert.deepEqual(filterLogs([], "", "all", "sync").sources, ["sync"]);
});

test("multiple sources and severities combine without losing counts or selected sources", () => {
  const entries = [log(1), log(2, "error"), log(3, "warn", "sync"), log(4, "error", "other")];
  const result = filterLogs(entries, "", ["warn", "error"], ["upload", "sync", "inactive"]);
  assert.deepEqual(result.matches, [entries[1], entries[2]]);
  assert.deepEqual(result.counts, { all: 3, info: 1, error: 1, warn: 1, debug: 0 });
  assert.deepEqual(result.sources, ["inactive", "other", "sync", "upload"]);
  assert.deepEqual(filterLogs(entries, "", [], []).matches, entries);
});

test("the timeline groups nearby events and indexes the first error for navigation", () => {
  const entries = [log(1000), log(1400, "error"), log(1900, "error"), log(2000, "debug")];
  const timeline = logTimeline(entries)!;
  const [first, last] = timeline.bars.filter((b) => b.counts.all);
  assert.equal(timeline.peak, 3);
  assert.equal(first.first, 0);
  assert.equal(first.error, 1);
  assert.equal(first.counts.error, 2);
  assert.equal(last.counts.debug, 1);
  assert.equal(last.first, 3);
  assert.equal(last.error, -1);
});

test("out-of-order events and second boundaries stay inside the chart", () => {
  const entries = [log(80100), log(120), log(120), log(1234567)];
  for (const sample of [entries.slice(0, 2), entries]) {
    const timeline = logTimeline(sample)!;
    assert.equal(
      timeline.bars.reduce((sum, b) => sum + b.counts.all, 0),
      sample.length,
    );
    assert.ok(timeline.from <= 120);
  }
});

test("undated entries remain searchable and do not shift chart targets", () => {
  const invalid = { ...log(1), time: "unknown" };
  assert.equal(logTimeline([]), null);
  assert.equal(logTimeline([invalid]), null);
  assert.equal(logTimeline([invalid, log(45)])!.bars.at(-1)?.first, 1);
  assert.equal(filterLogs([invalid], "上传", "all", "").matches.length, 1);
});
