import { differenceInCalendarDays, parseISO } from "date-fns";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";

export function dueForCollection(account: CollectionAccount, expression: string, date: Date) {
  if (account.cron !== expression) return false;
  if (!account.intervalDays) return true;
  if (!account.anchorDate) return false;
  const days = differenceInCalendarDays(date, parseISO(account.anchorDate));
  return days >= 0 && days % account.intervalDays === 0;
}
