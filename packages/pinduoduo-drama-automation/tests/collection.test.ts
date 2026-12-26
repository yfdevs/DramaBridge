import assert from "node:assert/strict";
import test from "node:test";
import type { APIRequestContext } from "playwright";
import { collectPinduoduo } from "../src/app/collection.js";

function mockApi(read: (url: string, data: Record<string, unknown>) => unknown) {
  return {
    async post(url: string, { data }: { data: Record<string, unknown> }) {
      const result = read(url, data);
      return { ok: () => true, async json() { return { success: true, result }; }, async dispose() {} };
    },
  } as unknown as APIRequestContext;
}
const topic = (topic_id: number, status = 1) => ({
  topic_id, title: "同名", status, reject_tips: "审核说明", status_name: "改版后的文案", plan_count: 8, feeds_count: 6,
});
const roster = { page: 1, page_size: 10, total: 1, model: [{ anchor_uid: 42 }] };

test("reads signed creators by page, follows each creator cursor and collects agency totals once", async () => {
  const stats: unknown[] = [];
  const seen: unknown[] = [];
  const data = await collectPinduoduo(mockApi((url, body) => {
    if (url.endsWith("list_signed_anchors")) {
      return { page: body.page, page_size: 1, total: 2, model: [{ anchor_uid: body.page }] };
    }
    if (url.endsWith("topic/list")) {
      seen.push([body.anchor_uid, body.page_context]);
      if (body.anchor_uid === "2") return { total_count: 2, has_more: false, topic_list: [topic(4, 3), topic(5, 99)] };
      return { total_count: 3, has_more: !body.page_context, topic_list: body.page_context
        ? [topic(3, 2)] : [topic(1, 0), { ...topic(2), page_context: "next" }] };
    }
    assert.ok(url.endsWith("topic/statistic/list"));
    stats.push(body);
    return { total: 101, list: Array.from({ length: body.page === 1 ? 100 : 1 }, (_, i) => ({
      topic_id: body.page === 1 ? i + 1 : 101, title: "同名", total_view_count: i, short_play_audit_status: 1,
    })) };
  }));
  assert.deepEqual(seen, [["1", null], ["1", "next"], ["2", null]]);
  assert.deepEqual(stats, [{ page: 1, page_size: 100 }, { page: 2, page_size: 100 }]);
  assert.deepEqual(data.dramas.map(x => x.statusName), ["待完结", "审核通过", "审核失败", "审核中", null]);
  assert.deepEqual(data.dramas.map(r => r.failureReason), [undefined, undefined, "审核说明", undefined, undefined]);
  assert.equal(data.dramas[4]?.status, 99);
  assert.equal(data.playbacks.length, 101);
  assert.equal(data.playbacks[0]?.playCount, 0);
  assert.equal(data.dramas[0]?.status, 0);
  assert.equal(data.playbacks[0]?.shortPlayAuditStatus, 1);
  assert.equal(data.playbacks[100]?.seriesId, "101");
  assert.ok(data.dramas.every(x => !("isOnline" in x)));
});

test("rejects broken pagination before uploading", async () => {
  for (const [result, error] of [
    [{ has_more: true, topic_list: [topic(1)] }, /游标/],
    [{ has_more: false, topic_list: [topic(1)] }, /未采集完整/],
    [{ has_more: false, topic_list: [topic(1), topic(1)] }, /重复/],
  ] as const) {
    await assert.rejects(collectPinduoduo(mockApi(url => url.endsWith("list_signed_anchors")
      ? roster : { total_count: 2, ...result })), error);
  }
  await assert.rejects(collectPinduoduo(mockApi(url => url.endsWith("list_signed_anchors") ? roster
    : url.endsWith("topic/list") ? { total_count: 0, has_more: false, topic_list: [] }
    : { total: 2, list: [] })), /播放量列表分页不完整/);
});
