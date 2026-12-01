import { startServer, type Client, type RunningServer } from "@folio/sdk";
export { startServer };
export type { RunningServer };

export type TableSnapshot = {
  spreadsheet: string;
  sheet: { sheet_id: string; title: string };
  revision: number;
  headers: string[];
  rows: { number: number; id: number; values: string[] }[];
};

/** Business writes use a worksheet revision so concurrent edits never get overwritten. */
export class FolioTable {
  constructor(readonly client: Client, readonly documentId: string, readonly worksheetId: number) {}

  static async open(server: RunningServer, documentId: string, title: string, headers: string[]) {
    const client = await server.drive.openWorkbook(documentId);
    const { worksheets } = await client.listWorksheets();
    const matches = worksheets.filter(sheet => sheet.title === title);
    if (matches.length > 1) throw new Error(`存在多个“${title}”工作表，请保留唯一工作表`);
    // A newly created drive sheet already contains an empty worksheet.
    let sheet = matches[0];
    if (!sheet && worksheets.length === 1) {
      const existing = await client.getWorksheet(worksheets[0]!.id);
      if (!existing.worksheet.cells.some(cell => cell.raw !== "")) {
        sheet = (await client.updateWorksheet(existing.worksheet.id, { title, expectedRevision: existing.worksheet.revision })).worksheet;
      }
    }
    if (!sheet) sheet = (await client.createWorksheet(title)).worksheet;
    const table = new FolioTable(client, documentId, sheet.id);
    const snapshot = (await client.getWorksheet(sheet.id)).worksheet;
    // Only initialize an entirely empty sheet; never repair/overwrite user headers.
    if (!snapshot.cells.some(cell => cell.raw !== "")) {
      const result = await client.writeValues(sheet.id, "A1", [headers], { expectedWorksheetRevision: snapshot.revision });
      if (result.conflicts.length) throw new Error("初始化表头时发生协同冲突，请重试");
      await client.updateWorksheet(sheet.id, { frozenRows: 1 });
    }
    return table;
  }

  async read(): Promise<TableSnapshot> {
    let offset = 0;
    let revision: number | undefined;
    const rows: TableSnapshot["rows"] = [];
    let headers: string[] = [];
    for (;;) {
      const page = await this.client.listRecords(this.worksheetId, { offset, limit: 1000 });
      if (revision !== undefined && revision !== page.worksheetRevision) throw new Error("表格正在被修改，请重试读取");
      revision = page.worksheetRevision;
      headers = page.headers;
      rows.push(...page.records.map(row => ({ number: row.rowNumber, id: row.rowId, values: headers.map(header => row.values[header] ?? "") })));
      offset += page.records.length;
      if (offset >= page.total) break;
      if (!page.records.length) throw new Error("Folio 返回了不完整的记录分页");
    }
    return { spreadsheet: this.documentId, sheet: { sheet_id: String(this.worksheetId), title: "" }, revision: revision!, headers, rows };
  }

  async writeCells(table: TableSnapshot, row: number, cells: { column: number; value: string }[]) {
    if (table.spreadsheet !== this.documentId || table.sheet.sheet_id !== String(this.worksheetId)) throw new Error("工作表不匹配");
    const values: Record<string, string> = {};
    for (const cell of cells) {
      const header = table.headers[cell.column];
      if (!header || table.headers.filter(item => item === header).length !== 1) throw new Error("回写列不存在或表头重复");
      values[header] = cell.value;
    }
    const result = await this.client.updateRecords(this.worksheetId, [{ rowNumber: row, values }], { expectedWorksheetRevision: table.revision });
    if (result.conflicts.length) throw new Error("协同数据已变更，结果未覆盖，请重试");
  }
}
