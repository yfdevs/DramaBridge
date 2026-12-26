import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import type { APIRequestContext } from "playwright";
import { collectKuaishou, collectionWeek, parseCollection } from "../../src/automation/collection.js";

const now = new Date("2026-12-31T16:00:00Z");
const range = { startDate: "2026-12-25", endDate: "2026-12-31" };
const csv = (rows: string) => Buffer.from("\uFEFF日期,短剧名称,视频-播放数,视频-点赞数\r\n" + rows);
const enums = { seriesStatus: { 1: "已上架", 2: "已下架" }, seriesAuditStatus: { 1: "待提交", 4: "发布成功" } };
async function workbook(second = "乙", status = "已上架", audit = "待提交") {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("明细");
  sheet.addRows([
    ["短剧信息", "审核状态", "上架状态", "总集数", "内容类型"],
    ["甲,一\nID：001", "发布成功", status, 2, "短剧"],
    [second + "\nID：002", audit, "已下架", 0, "漫剧"],
  ]);
  return Buffer.from(await book.xlsx.writeBuffer());
}

test("live status codes and two exports, Shanghai dates, quoted names, zero vs missing, per-series sums", async () => {
  assert.deepEqual(collectionWeek(now, 1), { ...range, startDate: range.endDate });
  assert.deepEqual(collectionWeek(now), range, enums);
  const files = [await workbook("乙", "新上架文案", "新拒审文案"), csv('2026-12-31,"甲,一",8,3\r\n2026-12-25,"甲,一",2,0\r\n2026-12-26,乙,0,1')];
  const calls: string[] = [];
  const api = {
    async post(url: string, options: { data: object }) {
      if (url.endsWith("/enum/suggest")) return {
        ok: () => true, dispose() {}, json: async () => ({ result: 1, data: { enumMap: {
          ...enums, seriesAuditStatus: { 4: "发布成功", 5: "新拒审文案" }, seriesStatus: { 1: "新上架文案", 2: "已下架" },
        } } }),
      };
      if (url.endsWith("/auditFailReason")) {
        assert.deepEqual(options.data, { seriesId: "002" });
        return { ok: () => true, dispose() {}, json: async () => ({ result: 1, data: {
          seriesFailReason: { failReason: "封面" }, episodeFailReasonList: [{ title: "第1集", failReason: "标题" }],
        } }) };
      }
      const i = calls.push(url) - 1;
      if (i === 1) assert.deepEqual(options.data, { source: 1, ...range });
      return { ok: () => true, headers: () => ({ "content-type": i ? "text/csv" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
        body: () => files[i], dispose() {} };
    },
  } as unknown as APIRequestContext;
  const result = await collectKuaishou(api, now);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /list\/download\/content$/);
  assert.match(calls[1], /downloadSeriesDetails$/);
  assert.deepEqual(result.dramas.map(d => [d.seriesId, d.seriesStatus]), [["001", 1], ["002", 2]]);
  assert.deepEqual(result.dramas.map(d => d.seriesAuditStatus), [4, 5]);
  assert.deepEqual(result.dramas.map(d => "failureReason" in d ? d.failureReason : undefined), [undefined, "封面；第1集：标题"]);
  assert.deepEqual(result.playbacks.map(d => [d.seriesName, d.playCount, d.daily.length]),
    [["甲,一", 10, 2], ["乙", 0, 1]]);
  assert.deepEqual((await parseCollection(await workbook(), csv(""), range, enums)).playbacks, []);
});

test("playbacks retain namesakes and titles absent from the catalog without guessing IDs", async () => {
  const result = await parseCollection(await workbook("甲,一"),
    csv('2026-12-26,"甲,一",1,0\n2026-12-26,"甲,一",2,0\n2026-12-26,丙,5,0'), range, enums);
  assert.deepEqual(result.playbacks.map(p => [p.seriesName, p.playCount, p.daily.length, "seriesId" in p]),
    [["甲,一", 3, 2, false], ["丙", 5, 1, false]]);
});

test("invalid exports fail before import", async () => {
  const list = await workbook();
  const day = '2026-12-26,"甲,一",1,0';
  await assert.rejects(parseCollection(await workbook("乙", "未知"), csv(day), range, enums), /上架状态/);
  await assert.rejects(parseCollection(list, csv("2026-12-26,,1,0"), range, enums), /缺少短剧名称/);
  await assert.rejects(parseCollection(list, csv("2026-12-24,乙,1,0"), range, enums), /日期/);
  await assert.rejects(parseCollection(list, csv("2026-12-26,乙,-1,0"), range, enums), /数量/);
  await assert.rejects(parseCollection(list, Buffer.from("登录"), range, enums), /缺少列/);
});
