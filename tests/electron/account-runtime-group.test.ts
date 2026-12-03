import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccountRuntimeGroup } from "../../electron/platforms/shared/account-runtime-group";

test("individual close and restart preserve siblings and release the old runtime", async () => {
  const closed: string[] = [];
  const group = await createAccountRuntimeGroup(["a", "b"], async id => ({
    getStatus: () => ({ running: true, accounts: [{ accountId: id, launched: true }] }),
    stop: async () => { closed.push(id); },
  }));
  await group.stopAccount("a");
  assert.deepEqual(closed, ["a"]);
  assert.deepEqual(group.getStatus().accounts.map(a => a.accountId), ["b"]);
  await group.addAccount("a");
  assert.equal(group.getStatus().accounts.length, 2);
  await group.stop();
  assert.deepEqual(closed.sort(), ["a", "a", "b"]);
});

test("a pending addition never blocks starting or closing another account", async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const closed: string[] = [];
  const group = await createAccountRuntimeGroup(["a"], async id => {
    if (id === "waiting") await pending;
    return {
      getStatus: () => ({ running: true, accounts: [{ accountId: id, launched: true }] }),
      stop: async () => { closed.push(id); },
    };
  });
  const addition = group.addAccount("waiting");
  try {
    await group.stopAccount("a");
    assert.deepEqual(closed, ["a"]);
    assert.equal(group.getStatus().running, true, "pending startup must survive closing the last open sibling");
    await group.addAccount("b");
    assert.ok(group.getStatus().accounts.some(a => a.accountId === "b"));
  } finally { finish(); await addition; await group.stop(); }
});

test("parallel account startup opens every sibling before an earlier account finishes login", { timeout: 3000 }, async () => {
  const started: string[] = [], stopped: string[] = [];
  let finishLogin!: () => void;
  const login = new Promise<void>(resolve => { finishLogin = resolve; });
  let siblingsOpened!: () => void;
  const opened = new Promise<void>(resolve => { siblingsOpened = resolve; });
  const counts = new Map<string, number>();
  const factory = async (id: string) => {
    counts.set(id, (counts.get(id) ?? 0) + 1);
    started.push(id);
    if (id === "waiting-login") await login;
    if (id === "ready") siblingsOpened();
    if (id === "broken") throw new Error("browser failed");
    return {
      getStatus: () => ({ running: true, accounts: [{ accountId: id, launched: true }] }),
      stop: async () => { stopped.push(id); },
    };
  };
  const starting = createAccountRuntimeGroup(["waiting-login", "broken", "ready"], factory, { parallelStartup: true });
  try {
    await opened;
    assert.deepEqual(started, ["waiting-login", "broken", "ready"]);
  } finally { finishLogin(); }
  const group = await starting;
  assert.equal(group.getStatus().running, true);
  await Promise.all([group.addAccount("extra"), group.addAccount("extra")]);
  assert.equal(counts.get("extra"), 1);
  await group.stop();
  assert.deepEqual(stopped.sort(), ["extra", "ready", "waiting-login"]);
});

test("adding and pausing accounts preserves sibling runtimes and existing work", async () => {
  const started: string[] = [],
    stopped: string[] = [];
  const gates = new Map<string, () => boolean>();
  const factory = async (id: string, gate: () => boolean) => {
    if (id === "broken") throw new Error("browser failed");
    started.push(id);
    gates.set(id, gate);
    return {
      getStatus: () => ({ running: true, accounts: [{ accountId: id, launched: true, paused: false }] }),
      stop: async () => {
        stopped.push(id);
      },
    };
  };
  const group = await createAccountRuntimeGroup(["a"], factory);
  await Promise.all([group.addAccount("b"), group.addAccount("b")]);
  assert.deepEqual(started, ["a", "b"]);
  assert.deepEqual(stopped, []);
  group.setAccountPaused("a", true);
  assert.equal(gates.get("a")!(), false);
  assert.equal(gates.get("b")!(), true);
  assert.equal(group.getStatus().accounts[0]!.paused, true);
  assert.deepEqual(stopped, [], "pausing must leave active work and browsers intact");
  group.setAccountPaused("a", false);
  assert.equal(gates.get("a")!(), true);
  await assert.rejects(group.addAccount("broken"), /browser failed/);
  assert.equal(group.getStatus().accounts.length, 2);
  await group.stop();
  assert.deepEqual(stopped.sort(), ["a", "b"]);
  assert.equal(gates.get("b")!(), false);
  await assert.rejects(group.addAccount("c"), /停止/);
});

test("stop during account startup closes the late browser without publishing it", async () => {
  let finish!: () => void;
  let starting!: () => void;
  const entered = new Promise<void>((resolve) => {
    starting = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const closed: string[] = [];
  const group = await createAccountRuntimeGroup(["a"], async (id) => {
    if (id === "b") {
      starting();
      await ready;
    }
    return {
      getStatus: () => ({ running: true, accounts: [{ accountId: id, launched: true, paused: false }] }),
      stop: async () => {
        closed.push(id);
      },
    };
  });
  const addition = group.addAccount("b");
  await entered;
  const stopping = group.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closed, ["a"], "healthy accounts close while a sibling is starting");
  finish();
  await assert.rejects(addition, /停止/);
  await stopping;
  assert.deepEqual(closed.sort(), ["a", "b"]);
  assert.deepEqual(group.getStatus().accounts, []);
});

test("initial sibling failure preserves successfully started accounts", async () => {
  const group = await createAccountRuntimeGroup(["broken", "a"], async (id) => {
    if (id === "broken") throw new Error("browser failed");
    return {
      getStatus: () => ({ running: true, accounts: [{ accountId: id, launched: true, paused: false }] }),
      stop: async () => {},
    };
  });
  assert.equal(group.getStatus().running, true);
  assert.deepEqual(
    group.getStatus().accounts.map((account) => account.accountId),
    ["a"],
  );
  await group.stop();
});

test("a retry closes only the accounts whose cleanup previously failed", async () => {
  const closed: string[] = [];
  const group = await createAccountRuntimeGroup(["a", "b"], async id => ({
    getStatus: () => ({ running: true, accounts: [{ accountId: id, launched: true }] }),
    stop: async () => {
      closed.push(id);
      if (id === "b" && closed.filter(value => value === id).length === 1) throw new Error("profile busy");
    },
  }));
  await assert.rejects(group.stop(), /profile busy/);
  await group.stop();
  assert.deepEqual(closed, ["a", "b", "b"]);
});
