import assert from "node:assert/strict";
import test from "node:test";
import type { APIRequestContext } from "playwright";
import { collectQq, parseQqReport, qqWeek } from "../../src/automation/collection.js";

const now = Date.parse("2027-01-01T16:01:00Z");
const week = { startDate: "2026-12-26", endDate: "2027-01-01" };
const csv = (rows: string) => Buffer.from("\uFEFF排名,剧目ID,剧名,有效播放量,收藏量,点赞量\r\n" + rows);
const line = '1,999999999999999999,"同名,剧",0,2,3';

function fixture(lastId = "101", end = week.endDate) {
  return {
    async storageState() { return { cookies: [{ name: "csrf_token", value: "example", domain: "aishortdrama.qq.com" }] }; },
    async post(url: string, { data }: { data: Record<string, unknown> }) {
      let result: object;
      if (url.endsWith("/drama/list/v1")) {
        assert.equal(data.page_size, 100);
        const dramas = Array.from({ length: data.page === 1 ? 100 : 1 }, (_, i) => ({
          drama_id: data.page === 1 ? String(i + 1) : lastId, title: "同名,剧", episode_count: 8,
          approval_status: [2, 2, 4, 5, 6, 6, 88, 3][i] ?? 1, approval_status_name: "新文案",
          has_been_visible: i === 0 || i === 2, episode_agg_status: i === 0 ? 6 : i === 8 ? 2 : 1,
          failure_reason: "资料不符",
          uploaded_episode_count: 8, published_episode_count: 4, update_status: 1,
          expected_online_time: i === 4 ? "1" : "0",
        }));
        result = { dramas, total: 101 };
      } else if (url.endsWith("/episode/list/v1")) {
        assert.equal(data.drama_id, "9");
        result = { episodes: [{ episode_index: 5, approval_status: 3, strike_reason: "画面" },
          { episode_index: 6, approval_status: 2, strike_reason: "旧原因" }] };
      } else {
        assert.equal(data.start_date, week.startDate);
        assert.equal(data.end_date, week.endDate);
        assert.equal(data.sort_field, 1);
        if (url.endsWith("/export/v1")) {
          assert.ok(!("page" in data));
          result = { file_name: "单剧区间表现_2026-12-26_2027-01-01.csv", file_data: csv(line).toString("base64") };
        } else result = { total: "1", start_date: week.startDate, end_date: end };
      }
      return { ok: () => true, async json() { return result; }, async dispose() {} };
    },
  } as unknown as APIRequestContext;
}

test("QQ uses seven complete Beijing days and keeps approval, visibility and episode state separate", async () => {
  assert.deepEqual(qqWeek(now, 1), { ...week, startDate: week.endDate });
  assert.deepEqual(qqWeek(now), week);
  const stages: string[] = [];
  const { dramas, playbacks } = await collectQq(fixture(), now, 7, label => stages.push(label));
  assert.deepEqual(stages, ["读取剧目", "查驳回 1", "剧目 2/2", "查播放量", "导出报表", "解析报表"]);
  assert.deepEqual(dramas.slice(6, 9).map(r => r.failureReason), [undefined, "资料不符", "第5集：画面"]);
  assert.equal(dramas.length, 101);
  assert.deepEqual(dramas.slice(0, 7).map(x => x.isOnline), [true, false, false, false, false, false, null]);
  assert.deepEqual(dramas.slice(0, 7).map(x => x.displayStatusName),
    ["已上线", "发布中", "已下架", "待上架", "待上线", "预约待上线", null]);
  assert.equal(dramas[0]?.episodeAggStatusName, "剧集部分已上架");
  assert.equal(dramas[4]?.episodeAggStatusName, "剧集已就绪");
  assert.equal(dramas[6]?.approvalStatus, 88);
  assert.deepEqual(playbacks, [{
    seriesId: "999999999999999999", seriesName: "同名,剧", rank: 1, playCount: 0, favoriteCount: 2, likeCount: 3,
  }]);
});

test("QQ rejects incomplete or duplicate results and mismatched dates", async () => {
  await assert.rejects(collectQq(fixture("1"), now), /重复/);
  await assert.rejects(collectQq(fixture("101", "2026-12-31"), now), /日期/);
  await assert.rejects(parseQqReport(csv(line), 2), /条数/);
  await assert.rejects(parseQqReport(csv(line + "\n" + line), 2), /重复/);
  await assert.rejects(parseQqReport(csv("1,123,示例,,0,0"), 1), /有效播放量/);
});

test("QQ logs page counts and missing rejection details without recording report data", async () => {
  const api = fixture();
  const post = api.post.bind(api);
  api.post = async (url, options) => {
    if (url.endsWith("/episode/list/v1")) throw Error("private upstream response");
    return post(url, options);
  };
  const notes: Record<string, unknown>[] = [];
  const warnings: Record<string, unknown>[] = [];
  const result = await collectQq(api, now, 7, undefined, {
    note: (event, fields) => notes.push({ event, ...fields }),
    warn: (event, fields) => warnings.push({ event, ...fields }),
  });
  assert.equal(result.dramas.length, 101);
  assert.deepEqual(notes.filter(n => n.page).map(n => [n.page, n.rows, n.total]), [[1, 100, 101], [2, 1, 101]]);
  assert.deepEqual(warnings, [{ event: "部分驳回详情读取失败，继续采集", missingReasons: 1, rejectedCount: 1 }]);
  assert.equal(notes.at(-1)?.playbackCount, 1);
  assert.doesNotMatch(JSON.stringify([notes, warnings]), /private|同名|999999999999999999|file_data/);
});
