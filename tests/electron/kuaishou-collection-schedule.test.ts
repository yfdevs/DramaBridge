import assert from "node:assert/strict";
import test from "node:test";
import { dueForCollection } from "../../electron/platforms/kuaishou-drama/collection-schedule";

test("only the configured cron runs and three-day intervals survive month boundaries", () => {
  const cron = "0 9 * * *";
  const account = { accountId: "1", accountName: "test", cron, intervalDays: 3 as const, anchorDate: "2026-02-27" };
  const due = (day: number) => dueForCollection(account, cron, new Date(2026, 1, day, 9));
  assert.deepEqual([24, 27, 28, 29, 30].map(due), [false, true, false, false, true]);
  assert.equal(dueForCollection({ ...account, cron: null }, cron, new Date()), false);
  assert.equal(dueForCollection(account, "0 9 * * 1", new Date(2026, 1, 27)), false);
});
