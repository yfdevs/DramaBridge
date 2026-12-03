import type { FolioTable } from "@dramabridge/folio";

export const transferHeaders = ["剧名", "集数", "原百度链接", "单层文件夹链接", "状态", "备注"];
const colors = { 待处理: "#dbeafe", 处理中: "#fef3c7", 已完成: "#dcfce7", 失败: "#fee2e2" };
const ruleId = "dramabridge-tiktok-transfer-status";

function columnName(index: number) {
  let name = "";
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
  return name;
}

// Rename the original column and move its messages in the same revision-checked write.
export async function configureTransferTable(table: FolioTable) {
  const snapshot = await table.read();
  const legacy = snapshot.headers.indexOf("处理信息");
  const status = legacy >= 0 ? legacy : snapshot.headers.indexOf("状态");
  const note = snapshot.headers.indexOf("备注");
  const result = snapshot.headers.indexOf("单层文件夹链接");
  if (status < 0 || note < 0 || result < 0 || (legacy >= 0 && snapshot.headers.includes("状态"))) {
    throw new Error("请检查 TikTok 表的状态、备注和单层文件夹链接列");
  }
  const writes = legacy < 0 ? [] : [{ address: columnName(status) + "1", raw: "状态" }];
  for (const row of snapshot.rows) {
    const message = legacy >= 0 ? row.values[legacy] : "";
    if (message) writes.push({ address: columnName(note) + row.number, raw: [row.values[note], message].filter(Boolean).join("\n") });
    if ((legacy >= 0 || !row.values[status]) && row.values.some(Boolean)) {
      writes.push({ address: columnName(status) + row.number, raw: row.values[result] ? "已完成" : message ? "失败" : "待处理" });
    }
  }
  if (writes.length) {
    const response = await table.client.writeCells(table.worksheetId, writes, { expectedWorksheetRevision: snapshot.revision });
    if (response.conflicts.length) throw new Error("TikTok 表正在编辑，请重试");
  }
  const sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
  const statusColumnId = sheet.columns[status]?.id;
  const headerCell = sheet.cells.find(cell => cell.rowId === sheet.rows[0]?.id && cell.columnId === statusColumnId);
  if (headerCell?.raw !== "状态") throw new Error("TikTok 表头已变更，请重试");
  const validation = { id: ruleId, type: "list" as const, left: status, right: status, top: 1, bottom: Math.max(99999, sheet.rows.length - 1),
    options: Object.keys(colors), optionColors: colors, showColors: true, strict: true };
  await table.client.updateWorksheet(table.worksheetId, { expectedRevision: sheet.revision, validations: [
    ...(sheet.validations ?? []).filter(rule => rule.id !== ruleId), validation,
  ] });
}

// Initialize new rows and requeue failed rows whose reason the collaborator cleared.
export async function readTransferTable(table: FolioTable) {
  const snapshot = await table.read();
  const status = snapshot.headers.indexOf("状态"), note = snapshot.headers.indexOf("备注");
  const result = snapshot.headers.indexOf("单层文件夹链接");
  if ([status, note, result].includes(-1)) throw new Error("TikTok 表缺少状态、备注或单层文件夹链接列");
  const writes = snapshot.rows.flatMap(row => {
    if (!row.values.some(Boolean)) return [];
    const current = row.values[status];
    const next = row.values[result] ? "已完成" : !current || (current === "失败" && !row.values[note]?.trim()) ? "待处理" : current;
    return current === next ? [] : [{ address: columnName(status) + row.number, raw: next }];
  });
  if (!writes.length) return snapshot;
  const update = await table.client.writeCells(table.worksheetId, writes, { expectedWorksheetRevision: snapshot.revision });
  if (update.conflicts.length) throw new Error("任务状态已变更，稍后重新读取");
  return table.read();
}
