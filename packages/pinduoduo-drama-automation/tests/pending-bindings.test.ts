import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import { pendingBindingOrder, recoverPendingBindings } from "../src/repair/pending-bindings.js";
import type { RebuildState } from "../src/repair/rebuild-log.js";
import { episodeFileName } from "../src/repair/episode-media.js";

const title = "绑定测试", uid = "123";
const state: RebuildState = { uid, title, topic: "9", newTopic: "7", count: 3, phase: "publishing",
  batchKey: "a".repeat(64), publishedIds: ["11"], pendingIds: ["33", "22"], pendingCount: 2, updatedAt: Date.now() };
const stage = { folder: "full-test", manifest: "b".repeat(64), cover: "cover.jpg",
  files: [1, 2, 3].map(n => ({ file: episodeFileName(title, n), declaration: 1, sha: "c".repeat(64) })) };
const feeds = ["11", "22", "33"].map((feed_id, n) => ({ feed_id, desc: episodeFileName(title, n + 1).slice(0, -4), status: 1, publish_time: Date.now() }));
const partial = { topic_id: "7", topic_title: title, topic_cover: "https://uimg.pddugc.com/cover.jpg",
  creator_type: 1, topic_apply: {}, status: 1, feeds_count: 1, order: ["11"], feed_list: feeds.slice(0, 1) };
const works = feeds.map(feed => ({ feedId: feed.feed_id, desc: feed.desc, publishTime: feed.publish_time }));

test("pending binding uses exact receipt IDs and native episode names, independently of response order", () => {
  assert.deepEqual(pendingBindingOrder(partial, state, stage, works.toReversed()), ["11", "22", "33"]);
  for (const invalid of [works.slice(0, 2), [works[0]!, works[1]!, { ...works[2]!, desc: works[1]!.desc }],
    [works[0]!, { ...works[1]!, feedId: "99" }, works[2]!]])
    assert.throws(() => pendingBindingOrder(partial, state, stage, invalid));
  assert.throws(() => pendingBindingOrder({ ...partial, order: ["99"] }, state, stage, works));
  assert.throws(() => pendingBindingOrder({ ...partial, topic_id: "9" }, state, stage, works));
});

test("approved unbound receipts get one durable binding request and a complete readback, with no upload or creation", async () => {
  let current = partial;
  let intent = 0, writes = 0;
  const page = { url: () => "https://mcn.pinduoduo.com/home/creator/shortplayManage?uid=123",
    evaluate: async (_: unknown, args: { endpoint?: string; path?: string; body: Record<string, unknown> }) => {
      if (args.endpoint?.endsWith("/detail")) return { body: { success: true, result: current } };
      if (args.endpoint?.endsWith("/video/query")) return { body: { success: true, result: {
        total: args.body.status === 1 ? works.length : 0, feeds: args.body.status === 1 ? works : [],
      } } };
      if (args.path?.endsWith("signed_contract/query")) return { result: { shortPlayActivityVer: { version: "v1" } } };
      if (args.path?.endsWith("video_protocol/query")) return { result: { map: {
        "10001": { protocolId: 1, protocolName: "规则", contentUrl: "https://example.com/1" },
        "10002": { protocolId: 2, protocolName: "承诺", contentUrl: "https://example.com/2" },
      } } };
      assert.equal(args.path, "/mms/gaia/topic/edit");
      assert.equal(intent, 1, "the intent must be durable before saving");
      assert.equal(args.body.topic_id, state.newTopic);
      assert.deepEqual(args.body.feed_ids, ["11", "22", "33"]);
      writes++;
      current = { ...partial, feeds_count: 3, order: ["11", "22", "33"], feed_list: feeds };
      return { result: true };
    },
  } as unknown as Page;
  const result = await recoverPendingBindings({ page, uid, detail: partial, state, stage, works,
    verify: async () => {}, intent: async value => { intent++; assert.deepEqual(value.order, ["11", "22", "33"]); } });
  assert.deepEqual(result.detail?.order, ["11", "22", "33"]);
  assert.equal(writes, 1);
  assert.equal(intent, 1);
});

test("an uncertain binding intent is read back without repeating its save", async () => {
  const result = await recoverPendingBindings({ page: {} as Page, uid, detail: partial,
    state: { ...state, bindingIntent: { order: ["11", "22", "33"], cover: partial.topic_cover, at: 1 } }, stage, works,
    verify: async () => assert.fail("must not submit"), intent: async () => assert.fail("must not submit") });
  assert.match(result.note, /未重复提交/);
});

test("a rejected receipt already present in the partial topic also blocks further binding", async () => {
  const page = { evaluate: async (_: unknown, args: { endpoint: string; body: { status: number } }) => {
    assert.equal(args.endpoint, "/mms/backbone/mcn/video/query");
    const found = args.body.status === 3 ? [{ ...works[1], memo: "内容违规" }]
      : args.body.status === 2 ? [works[2]!] : [];
    return { body: { success: true, result: { total: found.length, feeds: found } } };
  } } as unknown as Page;
  const result = await recoverPendingBindings({ page, uid,
    detail: { ...partial, feeds_count: 2, order: ["11", "22"], feed_list: feeds.slice(0, 2) }, state, stage, works,
    verify: async () => assert.fail("must wait for a new accepted edit"), intent: async () => assert.fail("must not bind") });
  assert.deepEqual(result.issues, [{ feedId: "22", position: 2, topic: "7", reason: "内容违规" }]);
});
