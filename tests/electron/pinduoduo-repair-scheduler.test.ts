import assert from "node:assert/strict";
import test from "node:test";
import { RepairScheduler } from "../../electron/platforms/pinduoduo-drama/repair-scheduler";

const first = { action: "prepare", accountKey: "A", topic: "1" };
const second = { ...first, topic: "2" };
function deferred() {
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  return { done, finish };
}

test("unrelated repairs run concurrently while same-drama mutations and account changes are protected", async () => {
  const scheduler = new RepairScheduler();
  const hold = deferred();
  const pending = scheduler.run(first, undefined, () => hold.done);
  const ok = async () => true;
  try {
    assert.equal(await scheduler.run(second, undefined, ok), true);
    assert.equal(await scheduler.run({ ...first, accountKey: "B" }, undefined, ok), true);
    assert.equal(await scheduler.run({ ...first, action: "status" }, undefined, ok), true);
    for (const action of ["get", "handoff", "prepare", "cleanup_completed", "delete_task"]) {
      await assert.rejects(scheduler.run({ ...first, action }, undefined, ok), /冲突/);
    }
    for (const action of ["login", "check_login"]) {
      await assert.rejects(scheduler.run({ accountKey: "A", action }, undefined, ok), /冲突/);
    }
  } finally { hold.finish(); await pending; }
  await assert.rejects(scheduler.run(first, undefined, async () => { throw Error("offline"); }), /offline/);
  assert.equal(await scheduler.run(first, undefined, ok), true);
});

test("discovery claims the resolved topic before download, even if an overlapping upload has finished", async () => {
  const scheduler = new RepairScheduler();
  const next = { action: "next", accountKey: "A" };
  const hold = deferred();
  const pending = scheduler.run(first, undefined, () => hold.done);
  await scheduler.run(next, undefined, async claim => {
    hold.finish();
    await pending;
    assert.throws(() => claim("1"), /进度已变化/);
  });
  await scheduler.run(next, first, async claim => {
    claim("2");
    await assert.rejects(scheduler.run(second, undefined, async () => {}), /冲突/);
    await scheduler.run({ ...first, topic: "3" }, undefined, async () => {});
  });
});

test("foreground concurrency is bounded and stopping cancels waiting operations", async () => {
  const scheduler = new RepairScheduler();
  const hold = deferred();
  let started = 0;
  const tasks = ["1", "2", "3", "4"].map(topic =>
    scheduler.run({ ...first, topic }, undefined, async () => { started++; await hold.done; }));
  assert.equal(started, 3);
  scheduler.cancelPending();
  hold.finish();
  const results = await Promise.allSettled(tasks);
  assert.equal(started, 3);
  assert.equal(results[3]?.status, "rejected");
  assert.equal(scheduler.writing, false);
});

test("foreground writes wait for pending journal updates and invalidate the background snapshot", async () => {
  const scheduler = new RepairScheduler();
  const hold = deferred();
  const pass = scheduler.background(async interrupted => {
    assert.equal(interrupted(), false);
    await hold.done;
    assert.equal(interrupted(), true);
  });
  let started = false;
  const pending = scheduler.run(first, undefined, async () => { started = true; });
  await scheduler.run({ action: "list", accountKey: "A" }, undefined, async () => {});
  assert.equal(started, false);
  hold.finish();
  await Promise.all([pending, pass]);
  assert.equal(started, true);
});

test("background uploads only exclude conflicting operations", async () => {
  const scheduler = new RepairScheduler();
  const worker = { ...first, action: "upload" };
  await scheduler.background(async interrupted => {
    const ok = async () => true;
    assert.equal(await scheduler.run({ ...first, action: "list" }, worker, ok), true);
    assert.equal(interrupted(), false);
    await assert.rejects(scheduler.run(first, worker, ok), /后台/);
    assert.equal(await scheduler.run(second, worker, ok), true);
    assert.equal(interrupted(), true);
  });
});
