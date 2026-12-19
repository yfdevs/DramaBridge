import { FolioTable, type RunningServer } from "@dramabridge/folio";
import { normalizeRecreationTitle } from "../../integrations/feishu/task-validation";
import type { TiktokRecreationMode } from "../../../src/platforms/tiktok-drama/recreation-types";

const legacyTitle = "TikTok 转存";

export const transferHeaders = ["剧名", "集数", "原百度链接", "单层文件夹链接", "状态", "备注"];
const colors = { 待处理: "#dbeafe", 处理中: "#fef3c7", 已完成: "#dcfce7", 失败: "#fee2e2" };
const ruleId = "dramabridge-tiktok-transfer-status";
const languageRuleId = "dramabridge-tiktok-transfer-language";
const languages = [
  "英语", "西班牙语", "葡萄牙语", "法语", "德语", "意大利语", "俄语", "日语", "韩语",
  "泰语", "越南语", "印尼语", "马来语", "菲律宾语", "印地语", "阿拉伯语", "土耳其语",
  "波兰语", "荷兰语", "中文", "粤语",
];

function columnName(index: number) {
  let name = "";
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26))
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

// Rename the original column and move its messages in the same revision-checked write.
export async function configureTransferTable(table: FolioTable, mode: TiktokRecreationMode = "100") {
  const snapshot = await table.read();
  const legacy = snapshot.headers.indexOf("处理信息");
  const status = legacy >= 0 ? legacy : snapshot.headers.indexOf("状态");
  const note = snapshot.headers.indexOf("备注");
  const result = snapshot.headers.indexOf("单层文件夹链接");
  if (status < 0 || note < 0 || result < 0 || (legacy >= 0 && snapshot.headers.includes("状态"))) {
    throw new Error("请检查 TikTok 表的状态、备注和单层文件夹链接列");
  }
  const writes = legacy < 0 ? [] : [{ address: columnName(status) + "1", raw: "状态" }];
  let language = -1;
  if (mode === "60") {
    language = snapshot.headers.indexOf("语种");
    if (language !== snapshot.headers.lastIndexOf("语种")) throw Error("TikTok 表的语种列重复");
    if (language < 0) {
      // Keep existing column positions, including user data without a header.
      const { worksheet } = await table.client.getWorksheet(table.worksheetId);
      const used = new Set(worksheet.cells.filter(cell => cell.raw).map(cell => cell.columnId));
      language = worksheet.columns.reduce((next, col, i) => used.has(col.id) ? i + 1 : next, 0);
      writes.push({ address: columnName(language) + "1", raw: "语种" });
    }
  }
  for (const row of snapshot.rows) {
    const message = legacy >= 0 ? row.values[legacy] : "";
    if (message)
      writes.push({
        address: columnName(note) + row.number,
        raw: [row.values[note], message].filter(Boolean).join("\n"),
      });
    if ((legacy >= 0 || !row.values[status]) && row.values.some(Boolean)) {
      writes.push({
        address: columnName(status) + row.number,
        raw: row.values[result] ? "已完成" : message ? "失败" : "待处理",
      });
    }
  }
  if (writes.length) {
    const response = await table.client.writeCells(table.worksheetId, writes, {
      expectedWorksheetRevision: snapshot.revision,
    });
    if (response.conflicts.length) throw new Error("TikTok 表正在编辑，请重试");
  }
  const sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
  const statusColumnId = sheet.columns[status]?.id;
  const headerCell = sheet.cells.find(
    (cell) => cell.rowId === sheet.rows[0]?.id && cell.columnId === statusColumnId,
  );
  if (headerCell?.raw !== "状态") throw new Error("TikTok 表头已变更，请重试");
  const validation = {
    id: ruleId,
    type: "list" as const,
    left: status,
    right: status,
    top: 1,
    bottom: Math.max(99999, sheet.rows.length - 1),
    options: Object.keys(colors),
    optionColors: colors,
    showColors: true,
    strict: true,
  };
  const validations = (sheet.validations ?? []).filter(rule => rule.id !== ruleId && rule.id !== languageRuleId);
  validations.push(validation);
  if (language >= 0) {
    if (!sheet.cells.some(cell => cell.rowId === sheet.rows[0]?.id &&
      cell.columnId === sheet.columns[language]?.id && cell.raw === "语种")) {
      throw Error("TikTok 语种列已变更，请重试");
    }
    validations.push({
      id: languageRuleId, type: "list", left: language, right: language,
      top: 1, bottom: validation.bottom, options: languages, strict: true,
    });
  }
  await table.client.updateWorksheet(table.worksheetId, {
    expectedRevision: sheet.revision,
    validations,
  });
}

// Initialize new rows and requeue failed rows whose reason the collaborator cleared.
export async function readTransferTable(table: FolioTable) {
  const snapshot = await table.read();
  const status = snapshot.headers.indexOf("状态"),
    note = snapshot.headers.indexOf("备注");
  const result = snapshot.headers.indexOf("单层文件夹链接");
  if ([status, note, result].includes(-1))
    throw new Error("TikTok 表缺少状态、备注或单层文件夹链接列");
  const writes = snapshot.rows.flatMap((row) => {
    if (!row.values.some(Boolean)) return [];
    const current = row.values[status];
    const next = row.values[result]
      ? "已完成"
      : !current || (current === "失败" && !row.values[note]?.trim())
        ? "待处理"
        : current;
    return current === next ? [] : [{ address: columnName(status) + row.number, raw: next }];
  });
  if (!writes.length) return snapshot;
  const update = await table.client.writeCells(table.worksheetId, writes, {
    expectedWorksheetRevision: snapshot.revision,
  });
  if (update.conflicts.length) throw new Error("任务状态已变更，稍后重新读取");
  return table.read();
}

// Only the runner sees the localized title. Its checkpoint key and output name
// change together, while Folio keeps the original title for collaborators.
export async function readTiktokTasks(table: FolioTable, mode: TiktokRecreationMode) {
  const snapshot = await readTransferTable(table);
  if (mode === "100") return snapshot;
  const language = snapshot.headers.indexOf("语种");
  const title = snapshot.headers.indexOf("剧名");
  if (language < 0 || language !== snapshot.headers.lastIndexOf("语种") || title < 0)
    throw Error("请检查 TikTok 60% 表的剧名和语种列");
  snapshot.rows = snapshot.rows.filter(({ values }) => {
    const selected = values[language]?.trim();
    if (!selected) return false;
    if (!languages.includes(selected)) return false;
    const name = normalizeRecreationTitle(values[title] || "");
    if (name) values[title] = `${name}-${selected}`;
    return true;
  });
  return snapshot;
}

export async function openTiktokRecreationTable(
  server: RunningServer,
  mode: TiktokRecreationMode,
  documentId?: string,
) {
  const title = `TikTok 二创 ${mode}%`;
  if (!documentId) {
    const page = await server.drive.list({
      kind: "sheet",
      query: "TikTok",
      recursive: true,
      limit: 1000,
    });
    const matches = page.items.filter(
      (item) => item.name === title || (mode === "100" && item.name === legacyTitle),
    );
    if (matches.length > 1) throw new Error(`存在多个 ${title} 表，请先整理 Folio 目录`);
    documentId = matches[0]?.id ?? (await server.drive.create({ kind: "sheet", name: title })).id;
  }
  // Preserve the original 100% worksheet and row IDs so existing checkpoints still match.
  if (mode === "100") {
    const client = await server.drive.openWorkbook(documentId);
    const sheets = (await client.listWorksheets()).worksheets;
    const legacy = sheets.find((sheet) => sheet.title === legacyTitle);
    if (legacy && !sheets.some((sheet) => sheet.title === title)) {
      await client.updateWorksheet(legacy.id, { title, expectedRevision: legacy.revision });
      await client.renameWorkbook(title, legacyTitle);
    }
  }
  const headers = mode === "60" ? [...transferHeaders, "语种"] : transferHeaders;
  const table = await FolioTable.open(server, documentId, title, headers);
  await configureTransferTable(table, mode);
  return table;
}
