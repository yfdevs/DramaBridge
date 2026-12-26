import assert from "node:assert/strict";
import test from "node:test";
import { PinduoduoCoverSource, synopsisRows } from "../../electron/platforms/pinduoduo-drama/cover-source";
import type { TableSnapshot } from "@dramabridge/feishu";

const table = (sheet: string, rows: string[][]): TableSnapshot => ({ spreadsheet: "token",
  sheet: { sheet_id: "s1", title: sheet, grid_properties: { row_count: 10, column_count: 3 } },
  headers: ["剧名", "简介", "拼多多简介"], rows: rows.map((values, i) => ({ number: i + 2, values })),
});
test("cover source reads both requested sheets and both synopsis columns with exact title matching", async () => {
  const calls: string[] = [];
  const source = new PinduoduoCoverSource({ read: async (_url, sheet, options) => {
    calls.push(sheet);
    assert.deepEqual(options?.columns, ["剧名"]);
    assert.deepEqual(options?.optionalColumns, ["简介", "拼多多简介"]);
    return table(sheet, [["目标剧", "简介" + sheet, "拼多多简介" + sheet], ["目标剧续集", "不得匹配", ""]]);
  } });
  const result = await source.resolve("目标剧");
  assert.deepEqual(calls, ["拼多多进度表-11月启用", "拼多多-新剧"]);
  assert.equal(result.sources.length, 2);
  assert.ok(result.sources.every(row => row.summary && row.pddSummary && row.url && row.row === 2));
  await source.resolve("目标剧");
  assert.equal(calls.length, 2);
  await assert.rejects(source.resolve("目标"), /未找到完整剧名/);
});
test("conflicting same-title records and missing synopsis data block generation", async () => {
  assert.throws(() => synopsisRows(table("测试", [["剧", "版本一", ""], ["剧", "版本二", ""]]), "剧", "url"), /同名记录/);
  assert.throws(() => synopsisRows({ ...table("测试", []), headers: ["剧名", "简介", "简介"] }, "剧", "url"), /唯一/);
  const source = new PinduoduoCoverSource({ read: async (_url, sheet) => table(sheet, [["剧", "", ""]]) });
  await assert.rejects(source.resolve("剧"), /简介均为空/);
});
test("a source sheet without the optional PDD synopsis column still contributes its real synopsis", async () => {
  const source = new PinduoduoCoverSource({ read: async (_url, sheet) => ({
    ...table(sheet, [["剧", "真实简介"]]), headers: ["剧名", "简介"],
  }) });
  const result = await source.resolve("剧");
  assert.equal(result.sources.length, 2);
  assert.ok(result.sources.every(row => row.summary === "真实简介" && row.pddSummary === ""));
});
