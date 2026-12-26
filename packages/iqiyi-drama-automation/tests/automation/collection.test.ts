import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import type { APIRequestContext } from "playwright";
import { collectIqiyi, parseComicPlaybacks, parseComicProjects } from "../../src/automation/collection.js";

async function excel(rows: (string | number | null)[][]) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("sheet").addRows(rows);
  return Buffer.from(await book.xlsx.writeBuffer());
}

const header = ["合集名称", "展现量", "播放量", "评论量", "点赞量"];

test("project codes follow IDs across pages and renamed labels, playback rows stay separate", async () => {
  const files = [
    await excel([["项目id", "项目标题", "ID", "项目状态"], ["001", "项目", "1234567890123456", "上线文案已调整"],
      ["002", "项目", null, "审核不上线"]]),
    await excel([header, ["名称", "8,000", "1,200", 1, 2], ["名称", 50, 0, 0, 0]]),
  ];
  const calls: string[] = [];
  let disposed = 0;
  const api = {
    async get(url: string, { params }: { params: object }) {
      calls.push(url);
      if (url.endsWith("/listNew")) {
        const pageNo = calls.length - 1;
        assert.deepEqual(params, { pageNo, pageSize: 2500 });
        const row = pageNo === 1 ? { id: "002", projectStatus: 3, offlineReason: "内容重复" } : { id: "001", projectStatus: 9, bossStatus: 0, offlineReason: "历史原因" };
        return { ok: () => true, json: async () => ({ code: 0, data: { pageNo, pageSize: 1, total: 2, list: [row] } }),
          dispose() { disposed++; } };
      }
      const i = url.endsWith("exportNew") ? 0 : 1;
      assert.deepEqual(params, i ? { pgcType: "manju", dateType: 8, startDate: "2016-12-24", endDate: "2026-12-21" }
        : { projectStatus: "", pageNo: 1, pageSize: 1 });
      return { ok: () => true, body: () => files[i], dispose() { disposed++; } };
    },
  } as unknown as APIRequestContext;
  const data = await collectIqiyi(api, new Date("2026-12-21T16:00:00Z"));
  assert.deepEqual(calls, ["https://mp-api.iqiyi.com/mp/comic-play/api/1.0/project/list/exportNew",
    "https://mp-api.iqiyi.com/mp/comic-play/api/1.0/project/listNew",
    "https://mp-api.iqiyi.com/mp/comic-play/api/1.0/project/listNew",
    "https://mp-api.iqiyi.com/mp/video-stat/api/1.0/albumStat/listExport"]);
  assert.equal(disposed, 4);
  assert.deepEqual(data.dramas.map(d => [d.projectStatus, d.projectStatusName]), [[9, "上线文案已调整"], [3, "审核不上线"]]);
  assert.deepEqual(data.dramas.map(d => d.failureReason), [undefined, "内容重复"]);
  assert.equal(data.dramas[0].bossStatus, 0);
  assert.equal(data.asOfDate, "2026-12-21");
  assert.deepEqual(data.dramas.map(d => [d.projectId, d.seriesId]), [["001", "1234567890123456"], ["002", null]]);
  assert.deepEqual(data.playbacks, [
    { seriesName: "名称", playCount: 1200, impressionCount: 8000, commentCount: 1, likeCount: 2 },
    { seriesName: "名称", playCount: 0, impressionCount: 50, commentCount: 0, likeCount: 0 },
  ]);
});

test("preserve new numeric project states including zero, reject unmatched IDs", async () => {
  const projects = await excel([["项目id", "项目标题", "项目状态"], ["1", "同名", "待提交"], ["2", "同名", "新增状态"]]);
  const plays = await excel([header]);
  const list = [{ id: 1, projectStatus: 0 }, { id: 2, projectStatus: 99 }];
  const api = { async get(url: string) {
    return {
      ok: () => true, body: () => url.endsWith("exportNew") ? projects : plays, dispose() {},
      json: async () => ({ code: 0, data: { pageNo: 1, pageSize: 2500, total: 2, list } }),
    };
  } } as unknown as APIRequestContext;
  assert.deepEqual((await collectIqiyi(api)).dramas.map(d => d.projectStatus), [0, 99]);
  list[1].id = 3;
  await assert.rejects(collectIqiyi(api), /ID 不一致/);
});

test("reject login pages and invalid exports, allow a report with headers but no rows", async () => {
  const api = { async get() {
    return { ok: () => true, status: () => 200, body: () => Buffer.from("<html>登录</html>"), dispose() {} };
  } } as unknown as APIRequestContext;
  await assert.rejects(collectIqiyi(api), /登录状态/);
  await assert.rejects(parseComicProjects(await excel([header])), /缺少列/);
  await assert.rejects(parseComicPlaybacks(await excel([header, ["示例", 1, "2万", 3, 4]])), /数量/);
  assert.deepEqual(await parseComicPlaybacks(await excel([header])), []);
});
