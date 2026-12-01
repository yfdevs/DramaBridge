import type { FolioTable } from "@dramabridge/folio";
import { kuaishouSyncStatusColors, kuaishouSyncTargetColors } from "./folio-reference";

function address(column: number, row: number) {
  let letters = "";
  for (let n = column + 1; n; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + (n - 1) % 26) + letters;
  return `${letters}${row}`;
}

/** Configure platform dropdowns without overwriting business rows or unrelated rules. */
export async function configureKuaishouSyncTable(table: FolioTable, accounts: { accountId: string; accountName: string }[] = []) {
  const client = table.client;
  const id = table.worksheetId;
  let sheet = (await client.getWorksheet(id)).worksheet;
  const header = await client.readValues(id, `A1:${address(sheet.columns.length - 1, 1)}`);
  const headers = header.values[0] ?? [];
  const previousProgress = headers.indexOf("完成进度");
  if (previousProgress >= 0 && sheet.conditionalFormats?.some(rule => rule.id === "dramabridge-kuaishou-progress")) {
    sheet = (await client.updateStructure(id, { op: "delete_col", index: previousProgress, count: 1, expectedRevision: sheet.revision })).worksheet;
    headers.splice(previousProgress, 1);
  }
  const status = headers.indexOf("同步状态"), source = headers.indexOf("来源账号"), targets = headers.indexOf("同步账号"), title = headers.indexOf("剧名");
  if ([status, source, targets, title].some(index => index < 0)) throw new Error("快手同步表缺少必要列，请检查表头");
  const widths: Record<string, number> = { 剧名: 240, 来源账号: 200, 同步账号: 320, 同步状态: 160, 备注: 360 };
  for (const [index, name] of headers.entries()) {
    const width = widths[name];
    // Widen defaults; preserve any larger widths set by collaborators.
    if (width && ((sheet.columns[index] as { size?: number })?.size ?? 112) < width) {
      sheet = (await client.updateStructure(id, { op: "resize_col", index, size: width, expectedRevision: sheet.revision })).worksheet;
    }
  }
  const bounds = (column: number) => ({ top: 1, left: column, bottom: sheet.rows.length - 1, right: column });
  const prefix = "dramabridge-kuaishou-";
  const names = [...new Set(accounts.map(account => accounts.filter(item => item.accountName === account.accountName).length === 1 && account.accountName ? account.accountName : account.accountId))];
  const validations = (sheet.validations ?? []).filter(rule => !rule.id.startsWith(prefix));
  validations.push({ id: `${prefix}status`, ...bounds(status), type: "list", options: Object.keys(kuaishouSyncStatusColors), optionColors: kuaishouSyncStatusColors, showColors: true, strict: true });
  for (const [column, kind, multiple] of [[source, "source", false], [targets, "targets", true]] as const) {
    const existing = sheet.validations?.find(rule => rule.id === `${prefix}${kind}`);
    const options = multiple ? Object.keys(kuaishouSyncTargetColors) : names.length ? names : existing?.options;
    if (options?.length) validations.push({ id: `${prefix}${kind}`, ...bounds(column), type: "list", options, optionColors: kuaishouSyncTargetColors, showColors: true, multiple, strict: false, hint: multiple ? "可多选，也可手动填写账号 UID" : "选择来源账号，或填写账号 ID" });
  }
  const conditionalFormats = (sheet.conditionalFormats ?? []).filter(rule => !rule.id.startsWith(prefix));
  await client.updateWorksheet(id, { expectedRevision: sheet.revision, frozenRows: 1, validations, conditionalFormats });
}
