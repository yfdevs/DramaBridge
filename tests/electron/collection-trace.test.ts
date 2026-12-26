import assert from "node:assert/strict";
import test from "node:test";
import { createCollectionTrace } from "../../electron/platforms/shared/collection-trace";

test("collection timings survive repeated progress and stop after cleanup without logging credentials", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const logs: Array<Record<string, unknown>> = [];
  const progress: (string | undefined)[] = [];
  const trace = createCollectionTrace("QQ 漫剧", "13812345678", "定时", label => progress.push(label),
    (level, message, fields) => logs.push({ level, event: message, ...fields as object }));
  trace.progress("排队中…");
  t.mock.timers.tick(100);
  trace.progress("上报播放量");
  t.mock.timers.tick(40_000);
  trace.progress("上报播放量");
  t.mock.timers.tick(20_000);
  assert.equal(logs[1].previousStageMs, 100);
  assert.equal(logs[2].level, "warn");
  assert.equal(logs[2].elapsedMs, 60_100);
  assert.equal(logs[2].stageMs, 60_000);
  trace.progress("待登录");
  trace.fail(new Error("拒绝 13812345678 https://example.com/private Cookie: private\nprivate"));
  trace.dispose();
  t.mock.timers.tick(120_000);
  assert.equal(logs.length, 5);
  assert.equal(logs[4].level, "error");
  assert.equal(logs[4].accountHint, "***5678");
  assert.equal(new Set(logs.map(item => item.runId)).size, 1);
  assert.doesNotMatch(JSON.stringify(logs), /13812345678|private/);
  assert.deepEqual(progress, ["排队中…", "上报播放量", "待登录", undefined]);
});
