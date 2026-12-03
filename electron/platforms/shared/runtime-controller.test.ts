import assert from "node:assert/strict";
import test from "node:test";

import { RuntimeController } from "./runtime-controller";

type TestRuntime = {
  stop: () => Promise<void>;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

test("coalesces concurrent runtime starts", async () => {
  const controller = new RuntimeController<TestRuntime>();
  const pending = deferred<TestRuntime>();
  let factoryCalls = 0;
  const factory = () => {
    factoryCalls += 1;
    return pending.promise;
  };
  const runtime = { stop: async () => undefined };

  const first = controller.start(factory);
  const second = controller.start(factory);
  pending.resolve(runtime);

  assert.equal(await first, runtime);
  assert.equal(await second, runtime);
  assert.equal(factoryCalls, 1);
  assert.equal(controller.current, runtime);
});

test("cleans up a runtime that finishes starting after background shutdown", async () => {
  const controller = new RuntimeController<TestRuntime>();
  const pending = deferred<TestRuntime>();
  let stopCalls = 0;
  const runtime = {
    stop: async () => {
      stopCalls += 1;
    },
  };

  const starting = controller.start(() => pending.promise);
  await new Promise(resolve => setImmediate(resolve));
  controller.stopInBackground();
  pending.resolve(runtime);

  await assert.rejects(starting, /服务启动已取消/);
  assert.equal(stopCalls, 1);
  assert.equal(controller.current, null);
  assert.equal(controller.running, false);
});

test("deduplicates concurrent runtime stops", async () => {
  const controller = new RuntimeController<TestRuntime>();
  const pendingStop = deferred<void>();
  let stopCalls = 0;
  await controller.start(async () => ({
    stop: () => {
      stopCalls += 1;
      return pendingStop.promise;
    },
  }));

  const first = controller.stop();
  const second = controller.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopCalls, 1);
  pendingStop.resolve();
  await Promise.all([first, second]);
  assert.equal(stopCalls, 1);
  assert.equal(controller.running, false);
});

test("one restart waits through slow cleanup and runs as soon as the profile is free", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new RuntimeController<TestRuntime>();
  const cleanup = deferred<void>();
  await controller.start(async () => ({ stop: () => cleanup.promise }));
  let stopped = false;
  const stopping = controller.stop().then(() => { stopped = true; });
  assert.equal(controller.pendingAction, "stop");
  const replacement = { stop: async () => undefined };
  const factory = t.mock.fn(async () => replacement);
  const first = controller.start(factory);
  const second = controller.start(factory);
  t.mock.timers.tick(60_000);
  assert.equal(controller.pendingAction, "restart");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal(factory.mock.callCount(), 0);
  cleanup.resolve();
  await stopping;
  assert.equal(await first, replacement);
  assert.equal(await second, replacement);
  assert.equal(controller.pendingAction, null);
  assert.equal(factory.mock.callCount(), 1);
});

test("a later stop cancels a restart waiting for the previous runtime", async () => {
  const controller = new RuntimeController<TestRuntime>();
  const cleanup = deferred<void>();
  await controller.start(async () => ({ stop: () => cleanup.promise }));
  const restart = controller.replace(async () => assert.fail("cancelled restart launched"));
  const cancelled = assert.rejects(restart, /已取消/);
  const stopping = controller.stop();
  cleanup.resolve();
  await Promise.all([stopping, cancelled]);
  assert.equal(controller.current, null);
});

test("a cleanup failure reaches the queued start and the next start retries cleanup", async () => {
  const controller = new RuntimeController<TestRuntime>();
  let closes = 0;
  await controller.start(async () => ({ stop: async () => {
    if (++closes === 1) throw new Error("profile busy");
  } }));
  await assert.rejects(controller.replace(async () => assert.fail("opened a busy profile")), /profile busy/);
  const next = { stop: async () => undefined };
  assert.equal(await controller.start(async () => next), next);
  assert.equal(closes, 2);
});
