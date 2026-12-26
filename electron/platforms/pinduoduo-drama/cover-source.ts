import type { FeishuTables, TableSnapshot } from "@dramabridge/feishu";
import { PINDUODUO_FULL_SOURCE_URL } from "./source-table";
import { PINDUODUO_DEFAULT_SOURCE_TABLE_URL } from "../../../src/platforms/pinduoduo-drama/defaults";

export type CoverSynopsis = {
  title: string;
  sources: { url: string; sheet: string; row: number; summary: string; pddSummary: string }[];
};
export function synopsisRows(table: TableSnapshot, title: string, url: string): CoverSynopsis["sources"] {
  const column = (name: string, optional = false) => {
    const found = table.headers.flatMap((header, i) => header.trim() === name ? [i] : []);
    if (!found.length && optional) return undefined;
    if (found.length !== 1) throw Error(`“${table.sheet.title}”需要唯一的“${name}”列`);
    return found[0]!;
  };
  const titleIndex = column("剧名")!, summary = column("简介", true), pddSummary = column("拼多多简介", true);
  const rows = table.rows.filter(row => row.values[titleIndex]?.trim() === title.trim()).map(row => ({
    url, sheet: table.sheet.title, row: row.number,
    summary: summary === undefined ? "" : row.values[summary]?.trim() ?? "",
    pddSummary: pddSummary === undefined ? "" : row.values[pddSummary]?.trim() ?? "",
  }));
  if (new Set(rows.map(row => JSON.stringify([row.summary, row.pddSummary]))).size > 1)
    throw Error(`“${table.sheet.title}”的“${title}”存在简介不同的同名记录，禁止猜选`);
  return rows;
}
export class PinduoduoCoverSource {
  private cached?: { at: number; tables: { table: TableSnapshot; url: string }[] };
  constructor(private tables: Pick<FeishuTables, "read">) {}
  async resolve(title: string): Promise<CoverSynopsis> {
    if (!this.cached || Date.now() - this.cached.at > 60_000) {
      const tables = await Promise.all([
        [PINDUODUO_FULL_SOURCE_URL, "拼多多进度表-11月启用"],
        [PINDUODUO_DEFAULT_SOURCE_TABLE_URL, "拼多多-新剧"],
      ].map(async ([url, sheet]) => ({ url: url!, table: await this.tables.read(url!, sheet!, {
        columns: ["剧名"], optionalColumns: ["简介", "拼多多简介"], sheetId: new URL(url!).searchParams.get("sheet") ?? undefined,
      }) })));
      this.cached = { at: Date.now(), tables };
    }
    const sources = this.cached.tables.flatMap(({ table, url }) => synopsisRows(table, title, url));
    if (!sources.length) throw Error(`两张来源表中未找到完整剧名“${title}”`);
    if (!sources.some(row => row.summary || row.pddSummary)) throw Error(`“${title}”的两种简介均为空，不能凭空生成封面`);
    return { title: title.trim(), sources };
  }
}
