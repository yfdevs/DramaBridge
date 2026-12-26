import assert from "node:assert/strict";
import test from "node:test";
import type { APIRequestContext } from "playwright";
import { collectDouyin } from "../../src/api/collection.js";

const seriesId = "7721613083776388120";
const albumId = "7721975800957766001";
const metric = (key: string, value: string) => ({ meta: { key, name: "新文案" }, data: { value } });

function fixture(problem = "", days: 1 | 7 = 7) {
  const calls: string[][] = [];
  const api = {
    async fetch(href: string, { data }: { data?: {
      genre: number; playlet_source?: number; playlet_ids: string[]; limit: number; offset: number;
      date_source: number; data_source: number; time_range: { end_time: string; start_time: string };
    } }) {
      const url = new URL(href);
      let result: unknown;
      if (!data) {
        assert.equal(url.searchParams.get("genre"), "15");
        assert.equal(url.searchParams.get("page_size"), "50");
        const first = url.searchParams.get("page_index") === "0";
        result = { total: 51, list: Array.from({ length: first ? 50 : 1 }, (_, i) => ({
          id: first ? (i ? String(i) : seriesId) : problem === "repeat" ? seriesId : "51",
          content: {
            book_name: "同名", final_chapter_number: 30, verify_status: i === 1 ? 3 : 2, on_shelf_audit_status: i === 2 ? 3 : 2,
            book_rejection_reason: "资料错误", on_shelf_rejection_reason: "正片重复",
            douyin_publish_status: [2, 0, 88, 3][i] ?? 1, fanqie_publish_status: [3, 2, 1, 0][i] ?? 1,
          },
        })) };
      } else if (url.pathname.includes("selected_playlet")) {
        assert.equal(data.genre, 15);
        result = { playlet_brief_infos: Array.from({ length: data.playlet_source ? 2 : 101 }, (_, i) => ({
          playlet_id: i ? String(i) : seriesId,
        })) };
      } else if (url.pathname.includes("metric/overview")) {
        assert.equal(data.data_source, 2);
        const value = data.playlet_ids.length === 1 ? (data.playlet_ids[0] === seriesId ? "7" : "0") : "7";
        result = { metrics: [
          metric("server_vv", problem === "sum" && data.playlet_ids.length === 1 ? "1" : value),
          metric("date", data.playlet_source ? "20251231" : "20260101"),
        ] };
      } else {
        assert.equal(data.date_source, 2);
        assert.equal(data.limit, 100);
        assert.equal(data.offset, 0);
        assert.equal(data.time_range.start_time, days === 1 ? "20251231" : "20251225");
        assert.equal(data.time_range.end_time, "20251231");
        calls.push(data.playlet_ids);
        result = {
          total: data.playlet_ids.length,
          playlet_ranks: data.playlet_ids.map(playlet_id => ({
            playlet_id, playlet_name: "同名", series_id: data.playlet_source ? "0" : albumId,
            metrics: data.playlet_source ? [metric("ctr", "1.3")] : [
              metric("server_vv", playlet_id === seriesId ? "7" : "0"),
              metric("server_vv_all", problem === "invalid" ? "" : "888"),
            ],
          })),
        };
      }
      return { ok: () => true, async json() { return { code: 0, data: result }; }, async dispose() {} };
    },
  } as unknown as APIRequestContext;
  return { api, calls };
}

test("Douyin and Hongguo retain separate publications, stable IDs, metrics and aligned dates", async () => {
  const { api, calls } = fixture();
  const result = await collectDouyin(api);
  assert.deepEqual(calls.map(ids => ids.length), [2, 100, 1]);
  assert.deepEqual(result.dramas.slice(0, 3).map(r => r.failureReason), ["正片重复", "资料错误；正片重复", undefined]);
  assert.equal(result.dramas.length, 51);
  assert.deepEqual(result.dramas.slice(0, 4).map(x => x.douyinOnline), [true, null, null, false]);
  assert.deepEqual(result.dramas.slice(0, 4).map(x => x.hongguoOnline), [false, true, false, null]);
  assert.equal(result.dramas[0]?.verifyStatusName, "审核通过");
  assert.equal(result.dramas[0]?.onShelfAuditStatusName, "审核不通过");
  assert.equal(result.dramas[2]?.douyinPublishStatus, 88);
  assert.equal(result.dramas[2]?.douyinPublishStatusName, null);
  assert.deepEqual(result.douyin[0], {
    seriesId, seriesName: "同名", douyinAlbumId: albumId, playCount: 888, periodPlayCount: 7,
  });
  assert.deepEqual(result.hongguo.map(x => x.playCount), [7, 0]);
  assert.equal(result.hongguo[0]?.seriesId, seriesId);
});

test("single day uses the common latest date and preserves the live cumulative count", async () => {
  const result = await collectDouyin(fixture("", 1).api, 1);
  assert.equal(result.startDate, "2025-12-31");
  assert.equal(result.endDate, result.startDate);
  assert.equal(result.douyin[0]?.playCount, 888);
});

test("rejects repeated pages, missing cumulative values and inconsistent Hongguo sums", async () => {
  await assert.rejects(collectDouyin(fixture("repeat").api), /重复/);
  await assert.rejects(collectDouyin(fixture("invalid").api), /server_vv_all/);
  await assert.rejects(collectDouyin(fixture("sum").api), /红果分剧播放量/);
});
