import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import { findExistingKuaishouDrama, missingKuaishouEpisodes, queryExistingKuaishouDrama } from "../../src/automation/new-existing-drama.js";
import type { KuaishouDramaPublishVariant } from "../../src/shared/types.js";

const envelope = (items: unknown[]) => ({ result: 1, successful: true, data: { data: items } });
const item = (seriesAuditStatus: number, other: Record<string, unknown> = {}) => ({
  seriesId: 123, seriesName: "新版短剧", contentType: 2, seriesAuditStatus,
  seriesRevenueList: [{ code: 2, desc: "IAA" }], ...other,
});

void test("new-site status 4 is success and status 5 is rejection, unlike legacy status codes", () => {
  for (const status of [2, 3, 4]) assert.equal(findExistingKuaishouDrama(envelope([item(status)]), "新版短剧", 3)?.state, "submitted");
  assert.equal(findExistingKuaishouDrama(envelope([item(5)]), "新版短剧", 3)?.state, "rejected");
  assert.equal(findExistingKuaishouDrama(envelope([item(1)]), "新版短剧", 3)?.state, "draft");
  assert.equal(findExistingKuaishouDrama(envelope([item(4)]), "新版短剧", 0), null);
  assert.equal(findExistingKuaishouDrama(envelope([item(4)]), "新版短剧续集", 3), null);
  assert.throws(() => findExistingKuaishouDrama(envelope([item(99)]), "新版短剧", 3), /STATUS_UNKNOWN/);
});

void test("unknown monetization of an existing submitted title stops rather than creating a duplicate", () => {
  assert.throws(() => findExistingKuaishouDrama(envelope([item(2, { seriesRevenueList: null })]), "新版短剧", 3), /REVENUE_UNKNOWN/);
  assert.equal(findExistingKuaishouDrama(envelope([item(1, { seriesRevenueList: null })]), "新版短剧", 3)?.state, "draft");
  assert.throws(() => findExistingKuaishouDrama(envelope([item(2), item(3, { seriesId: 124 })]), "新版短剧", 3), /AMBIGUOUS/);
  assert.equal(findExistingKuaishouDrama(envelope([item(1), item(4, { seriesId: 124 })]), "新版短剧", 3)?.miniSeriesId, 124);
});

void test("suggestions paginate by cursor and list requests use exact IDs with new pagination fields", async t => {
  const calls: { endpoint: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (endpoint: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ endpoint, body });
    if (endpoint.endsWith("/suggest")) return new Response(JSON.stringify({
      result: 1, successful: true, data: body.cursor === "" ? {
        items: [{ id: 999, name: "新版短剧续集" }], nextCursor: "next",
      } : { items: [{ id: 123, name: "新版短剧" }], nextCursor: "-1" },
    }));
    return new Response(JSON.stringify(envelope([item(4)])));
  });
  const page = { evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg) } as unknown as Page;
  const variant = { kind: "ad-unlock", title: "新版短剧" } as KuaishouDramaPublishVariant;
  assert.equal((await queryExistingKuaishouDrama(page, variant, {}))?.miniSeriesId, 123);
  assert.deepEqual(calls.map(call => call.body), [
    { keyword: "新版短剧", cursor: "" }, { keyword: "新版短剧", cursor: "next" },
    { seriesIdList: [123], pageQueryParam: { pageIndex: 1, pageSize: 50 } },
  ]);
});

void test("new episodes use one-based numbering and require persisted preview plus resource identity", () => {
  const detail = (episodeInfoList: unknown[]) => ({ result: 1, successful: true, data: { episodeInfoList } });
  const ready = { episodeSeqNo: 1, videoResourceId: 123, videoPreviewUrl: "https://example.test/video" };
  assert.deepEqual(missingKuaishouEpisodes(detail([ready, { episodeSeqNo: 2, videoResourceId: 456 }]), 3), [2, 3]);
  assert.deepEqual(missingKuaishouEpisodes(detail([ready]), 1), []);
  assert.throws(() => missingKuaishouEpisodes(detail([ready, ready]), 2), /编号重复/);
  assert.throws(() => missingKuaishouEpisodes(detail([{ ...ready, episodeSeqNo: 0 }]), 1), /编号重复/);
  assert.throws(() => missingKuaishouEpisodes({ result: 1, successful: true, data: { episodeList: [] } }, 1), /新版分集/);
});
