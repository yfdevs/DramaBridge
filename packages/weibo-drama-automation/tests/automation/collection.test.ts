import assert from "node:assert/strict";
import test from "node:test";
import type { APIRequestContext } from "playwright";
import { collectWeibo, parseWeiboReport } from "../../src/automation/collection.js";

const csv = (rows: string) => Buffer.from("\uFEFF合集ID,合集名称,作者UID,播放量,转发数,评论数,点赞数\r\n" + rows);
const row = '"=""999999999999999999""","同名,合集",00123,0,1,2,3';
function apiFor(lastId: string) {
  return {
    async get(url: string, { params }: { params: { id?: string; page: number; page_size: number; export?: number } }) {
      let bytes: Buffer;
      if (url.endsWith("/creator/album/list")) {
        assert.equal(params.page_size, 500);
        const list = Array.from({ length: params.page === 1 ? 500 : 1 }, (_, i) => ({
          id: i + 1, cluster_id: params.page === 1 ? String(i + 1) : lastId, name: "同名,合集",
          total_num: 10, status: [0, 2, -1, 6, -2, 100][i % 6], status_name: "改版", pub_uid: 123,
        }));
        bytes = Buffer.from(JSON.stringify({ status: 0, data: { list, total: 501, page: params.page, page_size: 500 } }));
      } else if (url.endsWith("/creator/album/info")) {
        if (params.id !== "3") throw Error("详情暂不可用");
        bytes = Buffer.from(JSON.stringify({ status: 0, data: {
          detail_info: { id: 3, cluster_id: "3", status: -1 },
          video_list: [{ albuminfo_id: 3, index_num: 2, status: -1, reject_reason: "画面" }],
        } }));
      } else {
        assert.ok(url.endsWith("/creator/datacenter/album_list"));
        bytes = params.export === 1 ? csv(row) :
          Buffer.from(JSON.stringify({ status: 0, data: { total: 1, end_date: "2026-12-21" } }));
      }
      return { ok: () => true, body: async () => bytes, dispose: async () => {} };
    },
  } as unknown as APIRequestContext;
}

test("Weibo paginates albums, maps numeric codes and uses the independent unfiltered export", async () => {
  const data = await collectWeibo(apiFor("501"));
  assert.equal(data.dramas[2]?.failureReason, "第2集：画面");
  assert.equal(data.dramas[8]?.failureReason, undefined);
  assert.equal(data.dramas.length, 501);
  assert.deepEqual(data.dramas.slice(0, 6).map(x => x.statusName), ["草稿", "上线中", "审核驳回", "已上线", "已下架", null]);
  assert.deepEqual(data.dramas.slice(0, 6).map(x => x.isOnline), [false, false, false, true, false, null]);
  assert.equal(data.dramas[5]?.status, 100);
  assert.equal(data.asOfDate, "2026-12-21");
  assert.deepEqual(data.playbacks, [{
    seriesId: "999999999999999999", seriesName: "同名,合集", authorUid: "00123",
    playCount: 0, repostCount: 1, commentCount: 2, likeCount: 3,
  }]);
});

test("rejects repeated pages, truncated exports, malformed IDs and non-numeric playback values", async () => {
  await assert.rejects(collectWeibo(apiFor("1")), /重复/);
  await assert.rejects(parseWeiboReport(csv(row), 2), /总数/);
  await assert.rejects(parseWeiboReport(csv(row + "\n" + row), 2), /重复/);
  await assert.rejects(parseWeiboReport(csv("=1+1,示例,123,0,0,0,0"), 1));
  await assert.rejects(parseWeiboReport(csv("123,示例,123,,0,0,0"), 1), /播放量/);
  await assert.rejects(parseWeiboReport(Buffer.from("登录失效"), 0), /表头/);
});
