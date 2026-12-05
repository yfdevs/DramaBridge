import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { FolioTable } from "@dramabridge/folio";
import { repairRows } from "./repair-table";

import type { RepairQueueState } from "../../../src/platforms/pinduoduo-drama/repair-service";
export type { RepairQueueState } from "../../../src/platforms/pinduoduo-drama/repair-service";
type Outcome = { status: "待修改" | "处理失败" | "待分析"; reportPath?: string; error?: string };
const marker = /(?:^|\n)\[自动改剧 (\d+) [\da-f-]+\]$/;

export function canClaimRepair(fields: Record<string, string>) {
  if (!fields["处理状态"] || fields["处理状态"] === "待分析") return true;
  const stamp = marker.exec(fields["处理备注"] || "");
  return !!(fields["处理状态"] === "分析中" && stamp && Number(stamp[1]) + 30 * 60_000 < Date.now());
}

export async function processRepairQueue(table: FolioTable, signal: AbortSignal, state: RepairQueueState,
  analyze: (fields: Record<string, string>) => Promise<string>, options: { key?: string; once?: boolean; onCommit?: (key: string, outcome: Outcome) => void } = {}) {
  while (!signal.aborted) {
    const snapshot = await table.read();
    const row = repairRows(snapshot).find(({ fields }) =>
      (!options.key || fields["视频ID"] === options.key) && canClaimRepair(fields));
    signal.throwIfAborted();
    if (!row) {
      state.message = "等待新的待分析视频";
      if (options.once) return;
      await wait(15000, undefined, { signal });
      continue;
    }
    const key = row.fields["视频ID"]!;
    const token = `[自动改剧 ${Date.now()} ${randomUUID()}]`;
    const notes = row.fields["处理备注"] || "";
    const original = row.fields["处理状态"] === "分析中" ? notes.replace(marker, "") : notes;
    const claimed = await table.client.updateRecords(table.worksheetId, [{ rowNumber: row.number, values: {
      处理状态: "分析中", 处理备注: [original, token].filter(Boolean).join("\n"),
    } }], { expectedWorksheetRevision: snapshot.revision });
    if (claimed.conflicts.length) continue;
    state.message = `正在分析 ${row.fields["视频标题"] || key}`;
    let outcome: Outcome;
    let fatal: unknown;
    try {
      signal.throwIfAborted();
      outcome = { status: "待修改", reportPath: await analyze(row.fields) };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (signal.aborted) outcome = { status: "待分析" };
      else if (error instanceof RepairVideoError) outcome = { status: "处理失败", error: detail };
      else { fatal = error; outcome = { status: "待分析" }; }
    }
    // Re-read by video ID after inference: the operator may have sorted or edited the sheet.
    let saved = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const fresh = await table.read();
      const current = repairRows(fresh).find(record => record.fields["视频ID"] === key);
      if (!current || current.fields["处理状态"] !== "分析中" || !current.fields["处理备注"]?.split("\n").includes(token)) break;
      const note = current.fields["处理备注"].split("\n").filter(line => line !== token).join("\n");
      const values: Record<string, string> = { 处理状态: outcome.status, 处理备注: [note, outcome.error].filter(Boolean).join("\n") };
      if (outcome.reportPath) values["分析与修改方案"] = [current.fields["分析与修改方案"], `分析报告：${outcome.reportPath}`].filter(Boolean).join("\n");
      const result = await table.client.updateRecords(table.worksheetId, [{ rowNumber: current.number, values }], { expectedWorksheetRevision: fresh.revision });
      if (!result.conflicts.length) { saved = true; break; }
    }
    if (!saved) throw new Error(`视频 ${key} 的记录已变更，请核对表格。${outcome.reportPath || ""}`);
    options.onCommit?.(key, outcome);
    if (fatal) throw fatal;
    if (outcome.reportPath) state.completed++;
    if (outcome.error) state.failed++;
    if (options.once) return;
  }
}
export class RepairVideoError extends Error {}
