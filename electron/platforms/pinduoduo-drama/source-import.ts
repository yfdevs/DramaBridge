import { Readable } from "node:stream";
import type { PinduoduoSourceCache } from "./source-table";

export const PINDUODUO_LOCAL_SOURCE_KEY = "pinduoduo:local-csv:v1";

/** Use the existing CSV reader so quoted commas, newlines and escaped quotes survive. */
export async function parsePinduoduoSourceCsv(text: string, name: string) {
  const { default: ExcelJS } = await import("exceljs");
  const workbook = new ExcelJS.Workbook();
  const sheet = await workbook.csv.read(Readable.from([text.replace(/^\uFEFF/, "")]), {
    map: (value: string) => value,
  });
  const headers = (sheet.getRow(1).values as string[]).map(value => value?.trim());
  const titleColumns = headers.flatMap((value, index) => value === "剧名" ? [index] : []);
  const linkColumns = headers.flatMap((value, index) => value === "全集链接" ? [index] : []);
  if (!linkColumns.length) headers.forEach((value, index) => { if (value === "网盘（原链接）") linkColumns.push(index); });
  if (titleColumns.length !== 1 || linkColumns.length !== 1) {
    throw new Error(`${name}：需要唯一的“剧名”列和“全集链接”或“网盘（原链接）”列`);
  }
  const index = new Map<string, PinduoduoSourceCache["entries"][number][1]>();
  let skipped = 0;
  sheet.eachRow((row, number) => {
    if (number === 1) return;
    const title = String(row.getCell(titleColumns[0]!).value ?? "").trim();
    const shareText = String(row.getCell(linkColumns[0]!).value ?? "").trim();
    if (!title || !/https?:\/\/pan\.baidu\.com\/s\/[A-Za-z0-9_-]+/i.test(shareText)) { skipped++; return; }
    const rows = index.get(title) ?? [];
    if (!rows.some(item => item.shareText === shareText)) rows.push({ number, shareText });
    index.set(title, rows);
  });
  return { index, skipped };
}

export async function preparePinduoduoSourceImport(files: Array<{ name: string; text: string }>, previous?: PinduoduoSourceCache) {
  const incoming = new Map<string, PinduoduoSourceCache["entries"][number][1]>();
  let skipped = 0;
  for (const file of files) {
    const parsed = await parsePinduoduoSourceCsv(file.text, file.name);
    skipped += parsed.skipped;
    for (const [title, rows] of parsed.index) {
      const combined = incoming.get(title) ?? [];
      for (const row of rows) if (!combined.some(item => item.shareText === row.shareText)) combined.push(row);
      incoming.set(title, combined);
    }
  }
  if (!incoming.size) throw new Error("所选 CSV 中没有有效的剧名和百度全集链接，请检查文件内容");
  const merged = new Map(previous?.entries ?? []);
  // A later import corrects matching titles; unrelated existing titles survive.
  for (const [title, rows] of incoming) merged.set(title, rows.map((row, i) => ({ ...row, number: i + 1 })));
  const conflicts = [...merged].filter(([, rows]) => rows.length > 1).map(([title]) => title);
  const snapshot: PinduoduoSourceCache = { key: PINDUODUO_LOCAL_SOURCE_KEY, at: Date.now(), entries: [...merged] };
  return { snapshot, count: incoming.size, total: merged.size, skipped, conflicts };
}
