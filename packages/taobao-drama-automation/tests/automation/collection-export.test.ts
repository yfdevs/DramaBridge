import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import type { APIRequestContext } from "playwright";
import { collectTaobao, parseTaobaoDetail, toTaobaoDrama } from "../../src/automation/collection-export.js";

const info = { collectionId: "001", title: "示例", type: 3, contentCount: 17, status: 2, recordStatus: 2, auditStatus: 2 };
const header = ["合集ID", "合集流查看次数", "合集内容查看次数"];
async function excel(rows: (string | number)[][]) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("合集详情").addRows(rows);
  return Buffer.from(await book.xlsx.writeBuffer());
}

test("only 2/2/2 is online, regardless of labels, missing fields and new codes", () => {
  assert.equal(toTaobaoDrama({ ...info, statusName: "已修改文案" }).isOnline, true);
  for (const field of ["status", "recordStatus", "auditStatus"]) {
    for (const value of [1, 0, -1, -2, 3, 99, null, undefined]) {
      assert.equal(toTaobaoDrama({ ...info, [field]: value }).isOnline, false);
    }
  }
  assert.equal(toTaobaoDrama({ ...info, recordStatus: -1, recordRejectReason: " 概要缺失 " }).failureReason, "概要缺失");
  assert.ok(!("failureReason" in toTaobaoDrama({ ...info, recordStatus: 1, recordRejectReason: "审核中" })));
  const unknown = toTaobaoDrama({ ...info, recordStatus: 99 });
  assert.equal(unknown.recordStatus, 99);
  assert.equal(unknown.recordStatusName, null);
});

for (const days of [1, 7] as const) test(`paginate and export the latest ${days} day(s) from the first detail page`, async () => {
  const bytes = await excel([header, ["001", 3, "1,000"], ["002", 0, 0]]);
  const pages: number[] = [];
  let polls = 0;
  const api = {
    async storageState() { return { cookies: [{ name: "_m_h5_tk", domain: ".taobao.com", value: "test_1" }] }; },
    async get(raw: string) {
      const url = new URL(raw);
      if (url.hostname.endsWith("aliyuncs.com")) return { ok: () => true, body: async () => bytes, dispose() {} };
      const payload = JSON.parse(url.searchParams.get("data")!);
      const apiName = url.searchParams.get("api")!;
      let model;
      if (apiName.endsWith("collection.list.query")) {
        pages.push(payload.pageNo);
        model = { pageIndex: payload.pageNo, pageCount: 2, totalCount: 11,
          data: Array.from({ length: payload.pageNo === 1 ? 10 : 1 }, (_, i) => ({
            collectionInfo: { ...info, collectionId: payload.pageNo * 100 + i },
          })) };
      } else if (apiName.endsWith("meta.data")) {
        model = { timeRanges: [{ timeRangeType: "1", timeRangeEnd: "20270101" }, { timeRangeType: "7", timeRangeEnd: "20270102" }] };
      } else if (apiName.endsWith("task.create")) {
        assert.equal(payload.scene, "collection_detail");
        const params = JSON.parse(payload.params);
        assert.equal(params.pageNo, 1);
        assert.equal(params.scene, "collectionDetail");
        assert.equal(params.timeRangeTypeStr, String(days));
        assert.deepEqual(JSON.parse(params.conditions), {
          ds: days === 1 ? "20270101" : "20270102", biz_line: "all", cycle_code: days + "d",
        });
        model = { taskId: 42 };
      } else {
        assert.equal(payload.taskId, 42);
        model = polls++ === 0 ? { taskId: 42, status: 1 }
          : { taskId: 42, status: 2, fileUrl: "https://guangguang-creator.oss-cn-zhangjiakou.aliyuncs.com/demo.xlsx" };
      }
      return { ok: () => true, text: async () => JSON.stringify({ ret: ["SUCCESS::OK"], data: { model, success: true } }), dispose() {} };
    },
  } as unknown as APIRequestContext;
  const result = await collectTaobao(api, days);
  assert.deepEqual(pages, [1, 2]);
  assert.equal(result.dramas.length, 11);
  assert.equal(result.startDate, days === 1 ? "2027-01-01" : "2026-12-27");
  assert.equal(result.endDate, days === 1 ? "2027-01-01" : "2027-01-02");
  assert.deepEqual(result.playbacks, [{ seriesId: "001", playCount: 1000, collectionConsumePv: 3 },
    { seriesId: "002", playCount: 0, collectionConsumePv: 0 }]);
});

test("reject incorrect export, duplicate ID and invalid counts", async () => {
  await assert.rejects(parseTaobaoDetail(await excel([["合集ID", "合集流查看次数"]])), /合集内容查看次数/);
  await assert.rejects(parseTaobaoDetail(await excel([header, ["1", 1, 1], ["1", 2, 3]])), /重复/);
  await assert.rejects(parseTaobaoDetail(await excel([header, ["1", 0, "-"]])), /查看次数异常/);
});
