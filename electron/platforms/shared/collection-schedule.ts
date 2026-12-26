import { runCollectionBatch } from "../../../src/platforms/shared/collection-batch";
import { differenceInCalendarDays, parseISO } from "date-fns";
import cron from "node-cron";
import { collectionSchedule } from "../../../src/platforms/shared/collection-schedules";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";

// Earlier versions kept unsupported cron strings for display only.
export function activeExpression(account: CollectionAccount) {
  if (!account.cron) return null;
  return account.customCron || collectionSchedule(account.cron, account.intervalDays) ? account.cron : null;
}

export function syncCollectionTimers(list: () => CollectionAccount[], run: (id: string, due: (account: CollectionAccount) => boolean) => Promise<unknown>) {
  const timers = new Map<string, ReturnType<typeof cron.schedule>>();
  function sync() {
    const wanted = new Set(list().map(activeExpression).filter(expression => expression !== null));
    for (const [expression, task] of timers) {
      if (!wanted.has(expression)) {
        timers.delete(expression);
        void task.destroy();
      }
    }
    for (const expression of wanted) {
      if (timers.has(expression)) continue;
      const task = cron.schedule(expression, async ({ date }) => {
        const due = (account: CollectionAccount) => dueForCollection(account, expression, date);
        await runCollectionBatch(list().filter(due), async ({ accountId }) => {
          // An earlier account can take minutes. Recheck edits and deletions before each run.
          const current = list().find(row => row.accountId === accountId);
          if (current && due(current)) await run(accountId, due).catch(() => undefined);
        });
      }, { noOverlap: true });
      timers.set(expression, task);
    }
  }
  return { sync, stop() {
    for (const task of timers.values()) void task.destroy();
    timers.clear();
  } };
}

export function dueForCollection(account: CollectionAccount, expression: string, date: Date) {
  if (activeExpression(account) !== expression) return false;
  if (!account.intervalDays) return true;
  if (!account.anchorDate) return false;
  const days = differenceInCalendarDays(date, parseISO(account.anchorDate));
  return days >= 0 && days % account.intervalDays === 0;
}
