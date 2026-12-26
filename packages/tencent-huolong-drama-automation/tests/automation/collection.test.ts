import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import { findHuolongTask, parseHuolongReport, readHuolongAlbums } from "../../src/automation/collection.js";

const album = (id: number, status: number) => ({
  cid: String(id), title: "示例", video_num: 1, total_episode: 10,
  shelf_status: { status, desc: "更新后的文案" }, verify_status: { status: id === 4 ? 102 : 101, desc: "改版", desc_datil: "版权缺失" },
});

test("all pages use shelf status independently from approval and display names", async () => {
  const first = Array.from({ length: 20 }, (_, i) => album(i, [1, 4, 8, 123128830][i % 4]!));
  const read = (page: number, id: number) => Promise.resolve({
    pagination: { total: 21, page_size: 20, page }, list: page === 1 ? first : [album(id, 999)],
  });
  const rows = await readHuolongAlbums(page => read(page, 20));
  assert.equal(rows.length, 21);
  assert.equal(rows[4]?.failureReason, "版权缺失");
  assert.equal(rows[0]?.failureReason, undefined);
  assert.deepEqual(rows.slice(0, 4).map(x => x.isOnline), [false, true, false, false]);
  assert.equal(rows[1]?.shelfStatusName, "更新后的文案");
  assert.equal(rows[0]?.verifyStatus, 101);
  assert.equal(rows[20]?.shelfStatus, 999);
  assert.equal(rows[20]?.isOnline, null);
  await assert.rejects(readHuolongAlbums(page => read(page, 1)), /重复/);
});

test("only accept this export notification, including on the next inbox page", async () => {
  const note = (body: string, task_id: string) => ({
    data: { appid: "data_center_download", extData: { body, task_id } },
  });
  const result = await findHuolongTask("专辑列表-123-abc", async body => {
    if ("pageContext" in body) {
      assert.deepEqual(body.pageContext, { page_condition: "next" });
      return { messages: [note("您的专辑数据（专辑列表-123-abc）已准备好", "new")] };
    }
    return { messages: [{}, note("专辑列表-123-old", "old")], hasNextPage: true, pageContext: { page_condition: "next" } };
  });
  assert.equal(result, "new");
  assert.equal(await findHuolongTask("专辑列表-123", async () => ({ messages: [] })), null);
});

test("export preserves duplicate titles, empty counts and actual zeroes, rejects partial exports", async () => {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("Sheet1").addRows([
    ["发布时间", "专辑名称", "专辑播放量"],
    ["2026-12-20 10:00", "同名", "0"],
    ["2026-12-21 10:00", "同名"],
    ["2026-12-22 10:00", "示例", "3077515"],
  ]);
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  const rows = await parseHuolongReport(bytes, 3);
  assert.deepEqual(rows.map(x => x.playCount), [0, null, 3077515]);
  assert.ok(rows.every(x => !("seriesId" in x)));
  await assert.rejects(parseHuolongReport(bytes, 4), /条数/);
});
