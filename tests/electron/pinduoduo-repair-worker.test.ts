import assert from "node:assert/strict";
import test from "node:test";
import { RepairWorker } from "../../electron/platforms/pinduoduo-drama/repair-worker";

test("worker reports the wait reason once and resumes after a foreground write", async () => {
  const events: string[] = [];
  let blocked = true;
  const worker = new RepairWorker({
    prepare: async () => "A", save() {}, blocked: () => blocked, log() {},
    onWait: reason => events.push(reason), closeIdle: async () => {}, process: async () => {},
  });
  await worker.setRunning(true, "UI");
  await worker.tick();
  await worker.tick();
  blocked = false;
  await worker.tick();
  worker.quit();
  assert.deepEqual(events, ["后台等待前台写入结束", "后台恢复巡检"]);
});

function fixture() {
  const state = { saved: "", attempts: 0, closed: 0, offline: false };
  const create = () => new RepairWorker({
    prepare: async () => "A",
    save: root => { state.saved = root; },
    blocked: () => false,
    log: () => {},
    closeIdle: async () => { state.closed++; },
    process: async root => {
      assert.equal(root, "A");
      state.attempts++;
      if (state.offline) throw new Error("fetch failed");
    },
  });
  return { state, create };
}

test("PDD restores only the enabled queue in the same directory and remembers a stop", async () => {
  const { state, create } = fixture();
  const worker = create();
  await worker.setRunning(true, "UI");
  worker.quit();
  const resumed = create();
  resumed.restore(state.saved, "A");
  assert.equal(resumed.running, true);
  await resumed.setRunning(false, "MCP");
  resumed.quit();
  const stopped = create();
  stopped.restore(state.saved, "A");
  assert.equal(stopped.running, false);
  stopped.restore("A", "B");
  assert.equal(stopped.running, false);
  assert.equal(state.saved, "");
});

test("PDD retries after an offline check without overlapping queue passes", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { state, create } = fixture();
  const worker = create();
  state.offline = true;
  await worker.setRunning(true, "MCP");
  await Promise.all([worker.tick(), worker.tick()]);
  assert.equal(state.attempts, 1);
  assert.equal(worker.running, true);
  assert.equal(worker.retrying, true);
  state.offline = false;
  t.mock.timers.tick(10_000);
  await Promise.resolve();
  assert.equal(worker.retrying, false);
  assert.equal(state.attempts, 2);
  t.mock.timers.tick(29_999);
  assert.equal(state.attempts, 2);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(state.attempts, 3);
  await worker.setRunning(false, "UI");
  t.mock.timers.tick(60_000);
  assert.equal(state.attempts, 3);
});

test("PDD honors a stop sent while startup is pending", async () => {
  const { state, create } = fixture();
  const worker = create();
  await Promise.all([worker.setRunning(true, "UI"), worker.setRunning(false, "MCP")]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(worker.running, false);
  assert.equal(state.saved, "");
  assert.equal(state.attempts, 0);
  assert.equal(state.closed, 1);
});
