import assert from "node:assert/strict";
import test from "node:test";
import cron from "node-cron";
import type { CollectionAccount } from "../../src/platforms/shared/collection-accounts";
import { dueForCollection, syncCollectionTimers } from "../../electron/platforms/shared/collection-schedule";

test("only the configured cron runs and three-day intervals survive month boundaries", () => {
  const cron = "0 9 * * *";
  const account = { accountId: "1", accountName: "test", cron, intervalDays: 3 as const, anchorDate: "2026-02-27" };
  const due = (day: number) => dueForCollection(account, cron, new Date(2026, 1, day, 9));
  assert.deepEqual([24, 27, 28, 29, 30].map(due), [false, true, false, false, true]);
  assert.equal(dueForCollection({ ...account, cron: null }, cron, new Date()), false);
  assert.equal(dueForCollection(account, "0 9 * * 1", new Date(2026, 1, 27)), false);
});

test("custom timers follow account edits, share a clock and ignore inactive legacy rows", async t => {
  const midnight = "0 0 * * *";
  const accounts: CollectionAccount[] = [
    { accountId: "old", accountName: "旧版", cron: midnight },
    { accountId: "a", accountName: "甲", cron: midnight, customCron: true },
    { accountId: "b", accountName: "乙", cron: midnight, customCron: true },
  ];
  const calls: string[] = [];
  const timers = syncCollectionTimers(() => accounts, async id => {
    calls.push(id);
    if (id === "a") accounts[2].cron = "30 16 * * 1-5";
  });
  t.after(() => timers.stop());
  timers.sync();
  timers.sync();
  assert.equal(cron.getTasks().size, 1);
  const [task] = cron.getTasks().values();
  const next = task.getNextRun()!;
  assert.deepEqual([next.getHours(), next.getMinutes(), next.getSeconds()], [0, 0, 0]);
  await task.execute();
  assert.deepEqual(calls, ["a"]);
  timers.sync();
  assert.equal(cron.getTasks().size, 2);
  accounts.splice(1);
  timers.sync();
  assert.equal(cron.getTasks().size, 0);
});
