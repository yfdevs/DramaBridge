import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import { audit, listTopics, replacementOrder, type Topic } from "../src/repair/episode-api.js";
import { episodeNumber } from "../src/repair/episode-number.js";
import {
  assertResolved,
  readEpisodeWorks,
  resolveEpisodes,
  searchWorks,
} from "../src/repair/episode-works.js";

const title = "小院里的故事";
const uid = "123";
const host = "https://mcn.pinduoduo.com/home/creator/manage?uid=" + uid;

test("a title with no matches can omit total_count, incomplete topic pages cannot", async () => {
  const read = (topic_list: unknown[], has_more: boolean) =>
    listTopics(
      {
        evaluate: async () => ({
          status: 200,
          body: { success: true, result: { topic_list, has_more } },
        }),
      } as unknown as Page,
      uid,
      title,
    );
  assert.deepEqual(await read([], false), { uid, total: 0, results: [], next: null });
  await assert.rejects(read([], true), /total_count/);
  await assert.rejects(
    read([{ topic_id: "1", title, plan_count: 12, status: 1 }], false),
    /total_count/,
  );
});

test("episode suffixes use the exact drama name, preserving titles with numbers and punctuation", () => {
  for (const suffix of [
    "-50",
    "-第50集",
    " - 第 050 集",
    "－第５０集。",
    "_0050",
    " 50集",
    "—第50集.",
    " - 第50集.mp4",
    "第50集",
    "（第50集）",
    "-第五十集",
    "【第50集】",
    "-EP.50",
    "–第50话",
    "-50.",
    "-50 、",
    "-第50集（大结局）",
    "_50【完结】",
    " - ５０ 集",
  ]) {
    assert.equal(episodeNumber(title, title + suffix), 50, suffix);
  }
  assert.equal(episodeNumber(title, "《" + title + "》-第47集."), 47);
  assert.equal(episodeNumber("1988 年的她", "1988年的她 - 第1集"), 1);
  assert.equal(episodeNumber("故事2", "故事2-50"), 50);
  assert.equal(episodeNumber("故事2", "故事2 50"), 50);
  assert.equal(episodeNumber("故事2", "【故事2】50"), 50);
  assert.equal(episodeNumber("你好，雪！", "你好,雪!-第1集"), 1);
  for (const bad of [
    title,
    "第50集",
    title + "外传-第50集",
    "新" + title + "-50",
    title + "2-50",
    title + "-0",
    title + "-预告",
    title + "-1-2",
    title + "-第5集第6集",
    title + "-1.5",
    title + "-第100001集",
    title + "（共50集）",
    title + "-第5集预告",
  ]) {
    assert.equal(episodeNumber(title, bad), undefined, bad);
  }
  assert.equal(episodeNumber("故事2", "故事250"), undefined);
  assert.equal(episodeNumber("故事2", "故事 250"), undefined);
});

const work = (feedId: string, desc: string, time = 10) => ({
  feedId,
  desc: title + desc,
  mediaUrl: "https://fixture.pddugc.com/" + feedId + ".mp4",
  status: 300,
  memo: "平台拒因",
  publishTime: time,
});
function topic(numbers: number[], failed: number[] = []): Topic {
  const feed_list = numbers.map((n, i) => ({
    feed_id: String(1000 + i),
    desc: title + "-" + n,
    status: failed.includes(n) ? 3 : 1,
    publish_time: 10,
  }));
  return {
    topic_title: title,
    topic_id: "7",
    feeds_count: numbers.length,
    status: 1,
    topic_cover: "cover",
    creator_type: 1,
    feed_list,
    order: feed_list.map((f) => f.feed_id),
  };
}

function mockPage(read: (body: Record<string, unknown>) => unknown) {
  return {
    url: () => host,
    evaluate: async (_: unknown, arg: { endpoint: string; body: Record<string, unknown> }) => {
      assert.equal(arg.endpoint, "/mms/backbone/mcn/video/query");
      return { status: 200, body: { success: true, result: read(arg.body) } };
    },
  } as unknown as Page;
}

test("unbound severe rejection on page 2 fills a gap, old rejections and similar dramas stay out", async () => {
  const d = topic([15, 16, 46, 48, 49, 50, 51, 52], [49, 50, 51]);
  const severe = { ...work("9999999999999999999", "-47"), status: 202, liveStatus: 2 };
  const rejected = [
    work("1005", "-第50集"),
    work("21", "-第47集.", 1),
    work("22", "-第52集", 1),
    work("23", "外传-第1集"),
    work("24", "-第15集", 1),
    severe,
  ];
  const calls: Record<string, unknown>[] = [];
  const page = mockPage((body) => {
    calls.push(body);
    if (body.status === 0) return { total: 2, feeds: [work("1004", "-49"), work("1006", "-51")] };
    return { total: 6, feeds: body.page === 1 ? rejected.slice(0, 5) : rejected.slice(5) };
  });
  const result = await readEpisodeWorks(page, uid, d, 52);
  assert.deepEqual(
    calls,
    [1, 2, 3].map((n) => ({
      uid,
      desc: title,
      pageFrom: 602131,
      queryType: 1,
      page: n === 3 ? 1 : n,
      status: n === 3 ? 0 : 3,
      pageSize: n === 3 ? 30 : 5,
    })),
  );
  assert.deepEqual(
    result.sources.filter((ep) => ep.reason).map((ep) => ep.position),
    [47, 49, 50, 51],
  );
  assert.deepEqual(result.unresolved, []);
  const gap = result.sources.find((ep) => ep.position === 47)!;
  assert.equal(gap.feedId, severe.feedId);
  assert.equal(gap.reason, "平台拒因");
  assert.equal(gap.mediaUrl, severe.mediaUrl);
  assert.equal(gap.unbound, true);
  assert.equal(result.count, 52);
  assert.equal(
    result.sources.find((ep) => ep.position === 49)!.mediaUrl,
    work("1004", "-49").mediaUrl,
  );
});

test("a newer non-rejected upload supersedes an old unbound rejection without masking detail-only issues", () => {
  const detail = topic([16, 16, 17], [17]);
  const result = resolveEpisodes(detail, [work("8", "-第15集.", 1)], [work("9", "-第15集", 2)]);
  assert.deepEqual(
    result.sources.map((ep) => ep.position),
    [17],
  );
  assert.deepEqual(result.duplicates, [16]);
  assert.deepEqual(result.unresolved, []);
});

test("a numbered sequel returned by a fuzzy search never adds or blocks a task for the first drama", () => {
  const result = resolveEpisodes(
    topic([1]),
    [work("20", "2-50"), work("21", "第二季-第50集"), work("22", "外传-50")],
    [],
  );
  assert.deepEqual(
    result.sources.map((ep) => ep.position),
    [1],
  );
  assert.deepEqual(result.unresolved, []);
  assert.throws(
    () => assertResolved(resolveEpisodes(topic([1]), [work("23", "-1-2")], [])),
    /需核对/,
  );
});

test("complementary fields from the same rejected and all-works ID are combined, while conflicting names block publication", () => {
  const d = topic([1, 3]);
  const rejected = { feedId: "8", status: 202, desc: "", mediaUrl: null, memo: "严重违规" };
  const detail = work("8", "-第2集");
  const result = resolveEpisodes(d, [rejected], [detail]);
  assert.equal(result.sources[1]?.position, 2);
  assert.equal(result.sources[1]?.mediaUrl, detail.mediaUrl);
  assert.equal(result.sources[1]?.status, 202);
  assert.equal(result.sources[1]?.reason, "严重违规");
  assert.throws(
    () => assertResolved(resolveEpisodes(d, [{ ...rejected, desc: title + "-4" }], [detail])),
    /不一致/,
  );
});

test("title fallbacks, conflicting numbers, missing numbers, ambiguous copies and out-of-range episodes", () => {
  const d = topic([1, 2]);
  const good = resolveEpisodes(d, [{ ...work("7", "-3"), title: title + "-第3集.", desc: "" }], []);
  assert.equal(good.sources.at(-1)?.position, 3);
  for (const items of [
    [work("1000", "-第2集")],
    [work("7", "-99")],
    [work("8", "-第3集"), work("9", "-3")],
    [work("7", "-第3集第4集")],
    [work("7", "")],
  ]) {
    const result = resolveEpisodes(d, items, [], 5);
    assert.throws(() => assertResolved(result), /需核对/);
  }
});

test("polluted, truncated, shifting or imprecise responses never become a smaller upload batch", async () => {
  const row = work("9876543210987654321", "-1");
  for (const reply of [
    () => ({ feeds: [row, row], total: 2 }),
    () => ({ feeds: [], total: 2 }),
    () => ({ feeds: [{ ...row, feedId: Number(row.feedId) }], total: 1 }),
    (body: Record<string, unknown>) => ({ feeds: [row], total: body.page === 1 ? 2 : 1 }),
  ])
    await assert.rejects(searchWorks(mockPage(reply), uid, title, 3), /分页|格式|总数/);
});

test("safe replacement looks up the original ID, and a missing severe episode can only fill a verified gap", () => {
  const d = topic([1, 2, 4, 5]);
  assert.deepEqual(replacementOrder(d, d.order, 4, "1002", "97"), ["1000", "1001", "97", "1003"]);
  assert.deepEqual(replacementOrder(d, d.order, 3, "9", "98", true), [
    "1000",
    "1001",
    "98",
    "1002",
    "1003",
  ]);
  assert.throws(() => replacementOrder(d, d.order, 3, "1002", "97"), /集号/);
  assert.throws(() => replacementOrder(d, d.order, 4, "9", "97", true), /缺集/);
  assert.throws(() => replacementOrder(d, d.order.slice(1), 4, "1002", "97"), /集序/);
  const gap = topic([1, 2, 5]);
  assert.throws(() => replacementOrder(gap, gap.order, 3, "9", "98", true), /缺集/);
});

test("missing descriptions are resolved only by the exact ID on the publication day", async () => {
  const d = topic([7, 8], [7]);
  d.feed_list[0]!.desc = "";
  const queries: Record<string, unknown>[] = [];
  const page = mockPage((body) => {
    queries.push(body);
    if (body.desc) return { total: 0, feeds: [] };
    return { total: 2, feeds: [work("8888", "-50"), work("1000", "-第7集.")] };
  });
  const result = await readEpisodeWorks(page, uid, d, 8);
  assert.equal(result.sources[0]?.feedId, "1000");
  assert.equal(result.sources[0]?.position, 7);
  assert.equal(result.sources[0]?.desc, title + "-第7集.");
  assert.deepEqual(result.unresolved, []);
  assert.equal(queries[2]?.status, 3);
  assert.equal(queries[2]?.uid, uid);
  assert.ok(queries[2]?.startTime !== undefined && queries[2]?.endTime !== undefined);
  const unmatched = await readEpisodeWorks(
    mockPage(() => ({ total: 0, feeds: [] })),
    uid,
    d,
    8,
  );
  assert.deepEqual(
    unmatched.sources.map((s) => s.position),
    [8],
  );
  assert.throws(() => assertResolved(unmatched), /缺少明确集号/);
});

test("only bound IDs may use a bare standalone episode marker", () => {
  const d = topic([2, 3], [2]);
  d.feed_list[0]!.desc = "第02集";
  const result = resolveEpisodes(d, [{ feedId: "91", desc: "第5集", status: 202 }], []);
  assert.deepEqual(
    result.sources.map((f) => f.position),
    [2, 3],
  );
  assert.deepEqual(replacementOrder(d, d.order, 2, d.order[0]!, "90"), ["90", "1001"]);
});

test("review and replacement accept a title-only ID but stop on conflicting numbers", async () => {
  const d = topic([1, 2, 3], [2]);
  d.feed_list[1]!.desc = "";
  d.feed_list[1]!.title = title + "-第2集";
  assert.deepEqual(replacementOrder(d, d.order, 2, "1001", "98"), ["1000", "98", "1002"]);
  d.feed_list[1]!.desc = title + "-3";
  assert.throws(() => replacementOrder(d, d.order, 2, "1001", "98"), /集号/);
  const review = (desc: string, workTitle: string, drama = title) =>
    audit(
      mockPage((body) =>
        body.status === 1
          ? { total: 1, feeds: [{ feedId: "98", desc, title: workTitle }] }
          : { total: 0, feeds: [] },
      ),
      uid,
      "98",
      Date.now(),
      { title: drama, position: 2 },
    );
  assert.equal((await review("", title + "-2")).stage, "approved");
  assert.equal((await review("春天-花开 - 第2集", "", "春天:花开")).stage, "approved");
  await assert.rejects(review(title + "-2", title + "-第3集"), /集号不匹配/);
});
