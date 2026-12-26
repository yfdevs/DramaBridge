import { app, shell } from "electron";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { logMain } from "../../main-logger";
import { archiveReport, pruneReports, type ReportAttempt } from "./collection-archive";

const directory = () => path.join(app.getPath("userData"), "collection-requests");

export async function saveCollectionReport(report: ReportAttempt) {
  try {
    await archiveReport(directory(), report);
  } catch (error) {
    logMain("warn", "采集请求留档失败，继续上报", { key: report.key, message: String(error) }, "collection");
  }
}

export async function openCollectionReports() {
  const folder = directory();
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const error = await shell.openPath(folder);
  if (error) throw Error(error);
}

export function scheduleReportCleanup() {
  const clean = () => pruneReports(directory()).catch(error =>
    logMain("warn", "采集请求清理失败", { message: String(error) }, "collection"));
  void clean();
  const timer = setInterval(clean, 60 * 60_000);
  timer.unref();
  app.once("will-quit", () => clearInterval(timer));
}
