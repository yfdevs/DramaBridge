import { realpath } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FolioTable } from "@dramabridge/folio";
import type { ScriptAiConfig } from "@dramabridge/drama-script-ai";
import { editRepairVideo } from "@dramabridge/pinduoduo-drama-automation";
import { checkedRepairRun, publishRepairEdit } from "./repair-assets";
import { repairRows } from "./repair-table";

const lease = /^\[本地剪辑 (\d+) [\da-f-]+\]$/m;
export function canEditRepair(fields: Record<string, string>) {
  if (fields["处理状态"] === "待修改") return true;
  const stamp = lease.exec(fields["处理备注"] || "");
  return !!(fields["处理状态"] === "修改中" && stamp && Number(stamp[1]) + 30 * 60000 < Date.now());
}
export async function resolveRepairReport(fields: Record<string, string>, outputRoot: string, key: string) {
  const matches = [...(fields["分析与修改方案"] || "").matchAll(/^分析报告：[ \t]*(.+)$/gm)];
  const raw = matches[matches.length - 1]?.[1]?.trim();
  if (!raw) throw new Error("此集尚无分析报告");
  const root = await checkedRepairRun(outputRoot, key, path.dirname(raw));
  const file = await realpath(raw);
  if (path.dirname(file) !== root || path.basename(file) !== "report.md")
    throw new Error("报告位置不属于此集的分析目录");
  return file;
}

export async function editRepairRecordVideo(
  table: FolioTable,
  key: string,
  outputRoot: string,
  ai: ScriptAiConfig,
  signal: AbortSignal,
  onSaved?: (status: string, note: string) => void,
) {
  const snapshot = await table.read();
  const row = repairRows(snapshot).find((r) => r.fields["视频ID"] === key);
  if (!row || !canEditRepair(row.fields)) return false;
  const token = `[本地剪辑 ${Date.now()} ${randomUUID()}]`;
  const previous = (row.fields["处理备注"] || "").split("\n").filter((line) => !lease.test(line));
  const claim = await table.client.updateRecords(
    table.worksheetId,
    [
      {
        rowNumber: row.number,
        values: {
          处理状态: "修改中",
          处理备注: [...previous, token].filter(Boolean).join("\n"),
        },
      },
    ],
    { expectedWorksheetRevision: snapshot.revision },
  );
  if (claim.conflicts.length) throw new Error("工作表已变更，请重新领取此集");
  let status = "待修改",
    output = "",
    note = "",
    failure: unknown;
  try {
    const report = await resolveRepairReport(row.fields, outputRoot, key);
    const source = await realpath(path.join(path.dirname(report), "source.mp4"));
    if (path.dirname(source) !== path.dirname(report)) throw new Error("原片必须在此集的报告目录内");
    const result = await editRepairVideo(report, ai, signal);
    output = result.output ? await publishRepairEdit(path.dirname(report), result.output) : "";
    note = [result.summary, result.review].filter(Boolean).join("。");
    status = output && !result.review ? "待补传" : "待人工复核";
  } catch (error) {
    failure = error;
    note = signal.aborted
      ? "本地剪辑已取消"
      : `本地剪辑失败：${error instanceof Error ? error.message : String(error)}`;
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const fresh = await table.read();
    const current = repairRows(fresh).find((r) => r.fields["视频ID"] === key);
    if (
      current?.fields["处理状态"] !== "修改中" ||
      !current.fields["处理备注"]?.split("\n").includes(token)
    )
      break;
    const notes = current.fields["处理备注"].split("\n").filter((line) => line !== token);
    const values: Record<string, string> = {
      处理状态: status,
      处理备注: [...notes, note].filter(Boolean).join("\n"),
    };
    if (output) values["修复文件"] = output;
    const saved = await table.client.updateRecords(
      table.worksheetId,
      [{ rowNumber: current.number, values }],
      { expectedWorksheetRevision: fresh.revision },
    );
    if (saved.conflicts.length) continue;
    if (failure) throw failure;
    onSaved?.(status, [note, output].filter(Boolean).join("\n"));
    return true;
  }
  throw new Error(`剪辑结果回写时记录已变更，请核对该集。${output}`);
}
