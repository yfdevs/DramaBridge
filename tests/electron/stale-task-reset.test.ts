/// <reference types="node" />
import assert from "node:assert/strict";
import test from "node:test";
import { ProgressTaskWatchdog, ghostIdleTimeoutMs, type WatchdogRecord } from "../../packages/automation-logging/src/task-watchdog";
import {
  cleanupTaskState, readCleanupTask, resetStalledTask,
  type CleanupPlatform, type CleanupRequest, type RemoteCleanupTask,
} from "../../electron/platforms/shared/stale-task-api";

function fixture(platform: CleanupPlatform = "taobao-drama") {
  const wechat = platform === "wechat-drama";
  const account = wechat ? "videoAccountId" : "accountId";
  const status = wechat ? "rpaStatus" : "status";
  const record: WatchdogRecord = {
    apiBaseUrl: "https://backend.test", taskId: 12, accountId: "account", workerId: "worker",
    attemptCount: 3, lastProgressAt: 0, state: "expired",
  };
  const task: RemoteCleanupTask = {
    id: 12, [account]: "account", [status]: "UPLOADING", rpaClaimTime: new Date(0).toISOString(),
    rpaAttemptCount: 3, rpaWorkerId: "worker", rpaResultJson: { progress: 24 },
  };
  const writes: string[] = [];
  const request: CleanupRequest = async (path, body) => {
    if (path.endsWith("/page")) {
      assert.equal(body?.[account], "account");
      return { total: 1, data: [structuredClone(task)] };
    }
    writes.push(path);
    if (path.endsWith("/report")) {
      assert.equal(body?.[wechat ? "accountTaskId" : "taskId"], 12);
      assert.equal(wechat ? body?.rpaStatus : body?.success, wechat ? "FAILED" : false);
      assert.equal(body?.workerId, "worker");
      assert.equal(body?.attemptCount, 3);
      assert.deepEqual(body?.resultJson, { progress: 24 });
      task[status] = "FAILED";
      task.lastErrorMessage = String(body?.errorMessage);
      task.updateTime = new Date(ghostIdleTimeoutMs).toISOString();
    } else {
      assert.equal(task[status], "FAILED");
      assert.deepEqual(body, wechat ? { accountTaskId: 12 } : undefined);
      task[status] = "READY";
    }
    return true;
  };
  return { record, task, status, writes, request };
}

for (const [platform, prefix, retry] of [
  ["taobao-drama", "/dramaAiRpa/taobao", "/accountTask/retry/12"],
  ["kuaishou-drama", "/dramaAiRpa/kuaishou", "/accountTask/retry/12"],
  ["wechat-drama", "/dramaAiRpa", "/confirmRpa"],
] as const) {
  test(`${platform} ends the original attempt, restores READY and verifies it`, async () => {
    const f = fixture(platform);
    await resetStalledTask(platform, f.record, f.request);
    assert.deepEqual(f.writes, [prefix + "/rpa/report", prefix + retry]);
    assert.equal(f.task[f.status], "READY");
  });
}

test("ignores old timeout reports, unrelated failures, and changed owners or progress", async () => {
  for (const change of [
    { status: "FAILED", lastErrorMessage: "任务领取后连续4小时无进展，定时巡检已清理并上报失败" },
    { status: "FAILED", lastErrorMessage: "上传失败" }, { status: "COMPLETED" },
    { accountId: "other" }, { rpaWorkerId: "other" }, { rpaAttemptCount: 0 },
    { updateTime: new Date(10).toISOString() },
  ]) {
    const f = fixture();
    Object.assign(f.task, change);
    await assert.rejects(resetStalledTask("taobao-drama", f.record, f.request));
    assert.deepEqual(f.writes, []);
  }
});

test("never retries a different attempt or a different failure after the interruption", async () => {
  for (const change of [{ rpaAttemptCount: 4 }, { rpaWorkerId: "new" }, { lastErrorMessage: "other" }]) {
    const f = fixture();
    await assert.rejects(resetStalledTask("taobao-drama", f.record, async (path, body) => {
      const result = await f.request(path, body);
      if (path.endsWith("/report")) Object.assign(f.task, change);
      return result;
    }));
    assert.deepEqual(f.writes, ["/dramaAiRpa/taobao/rpa/report"]);
  }
});

test("lost responses and a new claimant do not replay either write", async () => {
  const f = fixture();
  await resetStalledTask("taobao-drama", f.record, async (path, body) => {
    const result = await f.request(path, body);
    if (path.endsWith("/page")) return result;
    if (path.includes("/retry/")) Object.assign(f.task, { status: "UPLOADING", rpaAttemptCount: 4, rpaWorkerId: "new" });
    throw new Error("response lost");
  });
  assert.equal(f.writes.length, 2);
});

test("missing login and an unconfirmed interruption cannot trigger an ID-only retry", async () => {
  const f = fixture();
  await assert.rejects(resetStalledTask("taobao-drama", f.record, async () => { throw new Error("unauthorized"); }));
  await assert.rejects(resetStalledTask("taobao-drama", f.record, async (path, body) =>
    path.endsWith("/report") ? false : f.request(path, body)));
  assert.deepEqual(f.writes, []);
});

test("after restart only finish the interrupted retry, even if the reset just changed updateTime", async () => {
  const f = fixture();
  let saved: WatchdogRecord[] = [{ ...f.record, state: "running" }];
  let offline = true;
  const request: CleanupRequest = async (path, body) => {
    if (offline && path.includes("/retry/")) return true; // accepted, but state did not change
    return f.request(path, body);
  };
  const monitor = () => new ProgressTaskWatchdog({
    schedule: false, apiBaseUrl: () => f.record.apiBaseUrl,
    load: () => structuredClone(saved), save: rows => { saved = structuredClone(rows); },
    inspect: async record => {
      const task = await readCleanupTask("taobao-drama", record, request);
      return task && cleanupTaskState("taobao-drama", record, task);
    },
    reset: record => resetStalledTask("taobao-drama", record, request),
    reportSuccess: async () => { throw new Error("unexpected success"); },
  });
  const first = await monitor().sweep(ghostIdleTimeoutMs);
  assert.equal(first.errors, 1);
  assert.equal(first.reset, 0);
  assert.equal(saved[0].state, "expired");
  assert.equal(f.task.status, "FAILED");
  offline = false;
  const second = await monitor().sweep(ghostIdleTimeoutMs + 1);
  assert.equal(second.reset, 1);
  assert.equal(saved[0].state, "released");
  assert.equal(f.task.status, "READY");
  assert.deepEqual(f.writes, ["/dramaAiRpa/taobao/rpa/report", "/dramaAiRpa/taobao/accountTask/retry/12"]);
});
