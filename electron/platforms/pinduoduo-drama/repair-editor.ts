import { realpath } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FolioTable } from "@dramabridge/folio";
import type { ScriptAiConfig } from "@dramabridge/drama-script-ai";
import { editRepairVideo } from "@dramabridge/pinduoduo-drama-automation";
import { repairRows } from "./repair-table";

const lease = /^\[本地剪辑 (\d+) [\da-f-]+\]$/m;
export function canEditRepair(fields: Record<string, string>) {
  if (fields["处理状态"] === "待修改") return true;
  const stamp = lease.exec(fields["处理备注"] || "");
  return !!(fields["处理状态"] === "修改中" && stamp && Number(stamp[1]) + 30 * 60000 < Date.now());
}
export async function editRepairRecordVideo(
  table: FolioTable,
  key: string,
  outputRoot: string,
  ai: ScriptAiConfig,
  signal: AbortSignal,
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
    const reports = [...(row.fields["分析与修改方案"] || "").matchAll(/^分析报告：[ \t]*(.+)$/gm)];
    const raw = reports[reports.length - 1]?.[1]?.trim();
    if (!raw) throw new Error("此集没有分析报告路径，请先分析");
    const root = await realpath(path.join(outputRoot, "改剧分析", key));
    const report = await realpath(raw);
    for (const file of [report, await realpath(path.join(path.dirname(report), "source.mp4"))]) {
      const relative = path.relative(root, file);
      if (relative.startsWith("..") || path.isAbsolute(relative))
        throw new Error("报告和原片必须在此集的分析目录内");
    }
    const result = await editRepairVideo(report, ai, signal);
    output = result.output;
    note = result.review;
    status = output ? "待补传" : "待人工复核";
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
    return true;
  }
  throw new Error(`剪辑结果回写时记录已变更，请核对该集。${output}`);
}
