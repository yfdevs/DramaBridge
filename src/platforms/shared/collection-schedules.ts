export type CollectionSchedule = {
  label: string;
  detail: string;
  cron: string | null;
  intervalDays?: 3;
};

export const collectionSchedules: readonly CollectionSchedule[] = [
  { label: "仅手动", detail: "仅手动", cron: null },
  { label: "每天", detail: "每天 09:00", cron: "0 9 * * *" },
  // A day-of-month step resets at each month boundary. Keep a calendar-day interval instead.
  { label: "每 3 天", detail: "每 3 天 09:00", cron: "0 9 * * *", intervalDays: 3 },
  { label: "每周", detail: "每周一 09:00", cron: "0 9 * * 1" },
  { label: "每月", detail: "每月 1 日 09:00", cron: "0 9 1 * *" },
];

export function collectionSchedule(cron: string | null, intervalDays?: number) {
  return collectionSchedules.find(option => option.cron === cron && option.intervalDays === intervalDays);
}
