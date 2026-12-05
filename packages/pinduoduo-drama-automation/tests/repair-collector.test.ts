import { requestPinduoduoPageApi } from "../src/repair/page-api.js";
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { collectPinduoduoRejectedVideos, scanPinduoduoRejectedPage, pinduoduoRepairSubjectSchema } from "../src/repair/collector.js";
import { createRepairCatalog } from "../src/repair/catalog.js";
import type { PinduoduoRepairCatalog } from "../src/repair/records.js";

test("uses the institution name from base_info, not the creator or login alias", () => {
  assert.equal(pinduoduoRepairSubjectSchema.parse({ success: true, result: { agency_name: "明星说", user_name: "Lyuf", anchor_name: "草莓漫剧" } }).result.agency_name, "明星说");
  assert.throws(() => pinduoduoRepairSubjectSchema.parse({ success: true, result: { anchor_name: "草莓漫剧" } }));
});

test("matches platform drama names and episode totals, reusing cached names and refreshing new dramas", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const context = await browser.newContext(); let requests = 0;
    let cached: PinduoduoRepairCatalog | undefined;
    await context.route("https://mcn.pinduoduo.com/**", async route => {
      if (route.request().url().includes("/home/creator/shortplayManage")) {
        await route.fulfill({ contentType: "text/html", body: `<script>fetch('/mms/gaia/topic/list',{method:'POST',body:JSON.stringify({anchor_uid:'123',tab_type:1})})</script>` }); return;
      }
      requests++;
      await route.fulfill({ json: { success: true, result: { total_count: 1, has_more: false, topic_list: [{ topic_id: requests, title: requests === 1 ? "一碗面，十八年" : "新剧", plan_count: requests === 1 ? 71 : 10 }] } } });
    });
    const catalog = createRepairCatalog(context, "123", { signal: new AbortController().signal, onProgress() {}, onCatalog: value => { cached = value; } });
    assert.deepEqual(await catalog.match("一碗面，十八年63"), { dramaTitle: "一碗面，十八年", episodeNumber: 63, episodeCount: 71 });
    assert.equal(await catalog.match("不明确的标题"), undefined);
    assert.equal(requests, 1);
    await catalog.close();
    const fresh = createRepairCatalog(context, "123", { signal: new AbortController().signal, catalog: cached, onProgress() {} });
    assert.equal((await fresh.match("一碗面，十八年63"))?.episodeCount, 71);
    assert.equal(requests, 1);
    assert.equal((await fresh.match("新剧 - 第3集"))?.episodeNumber, 3);
    assert.equal(requests, 2);
    await fresh.close();
  } finally { await browser.close(); }
});

test("collects only the requested creator's filtered response, paginates via UI, and commits before advancing", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    const requests: unknown[] = [];
    await page.route("https://mcn.pinduoduo.com/**", async route => {
      if (route.request().url().includes("/home/creator/manage")) {
        await route.fulfill({ contentType: "text/html; charset=utf-8", body: `<button onclick="load(1)">未通过</button><button data-testid="beast-core-pagination-next" onclick="load(++current)">下一页</button><script>let current=1;function load(page){current=page;return fetch('/mms/backbone/mcn/video/query',{method:'POST',headers:{'content-type':'application/json','x-site-owned':'yes'},body:JSON.stringify({status:3,uid:'123',page,pageSize:1})});}</script>` }); return;
      }
      if (route.request().headers()["x-site-owned"] !== "yes") { await route.fulfill({status: 403, json: {error_code: 403}}); return; }
      const request = route.request().postDataJSON(); requests.push(request);
      assert.equal(route.request().headers()["x-site-owned"], "yes");
      await route.fulfill({ json: { success: true, result: { total: 2, feeds: [{ feedId: `705962923299679153${request.page}`, desc: `测试 - 第${request.page}集`, status: 300, publishTime: 1, memo: "剪辑混乱" }] } } });
    });
    const committed: number[] = [];
    await scanPinduoduoRejectedPage(page, { uid: "123", name: "测试作者" }, "机构", { startPage: 1, maxPages: 2, signal: new AbortController().signal, onProgress() {}, onPage: async (videos, progress) => {
      assert.equal(videos[0]!.creatorUid, "123");
      assert.equal(typeof videos[0]!.feedId, "string");
      committed.push(progress.nextPage);
    } });
    assert.deepEqual(committed, [2, 1]);
    assert.equal(requests.length, 2);
    let count = 0;
    await assert.rejects(scanPinduoduoRejectedPage(page, { uid: "123", name: "测试作者" }, "机构", { startPage: 1, maxPages: 2, signal: new AbortController().signal, onProgress() {}, onPage: async () => { count++; throw new Error("Folio 写入冲突"); } }), /Folio 写入冲突/);
    assert.equal(count, 1);
    assert.equal(requests.length, 3, "never advances to page two after a failed write");
  } finally { await browser.close(); }
});


test("stopping background collection closes only its own tab and preserves the service browser", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const context = await browser.newContext();
    const servicePage = await context.newPage();
    await servicePage.setContent("<p>service stays open</p>");
    await context.route("https://mcn.pinduoduo.com/**", route => route.fulfill({ contentType: "text/html", body: "<p>loading</p>" }));
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await assert.rejects(collectPinduoduoRejectedVideos({userDataDir: "shared-account"}, {
        startPage: 1, maxPages: 5, signal: controller.signal,
        onProgress: () => { timer = setTimeout(() => controller.abort(new Error("service stopped")), 50); },
        onPage: async () => { assert.fail("aborted collection must not commit"); },
      }, context));
    } finally { clearTimeout(timer); }
    assert.equal(servicePage.isClosed(), false);
    assert.equal(browser.isConnected(), true);
    assert.deepEqual(context.pages(), [servicePage]);
    assert.equal(await servicePage.locator("p").textContent(), "service stays open");
  } finally { await browser.close(); }
});


test("requests history pages directly in the logged-in page, with no pagination clicks or advance after failed commits", async () => {
  const browser = await chromium.launch({channel: "chromium", headless: true});
  try {
    const page = await browser.newPage();
    const requested: number[] = [];
    await page.route("https://mcn.pinduoduo.com/**", async route => {
      if (route.request().method() === "GET") {
        await route.fulfill({contentType: "text/html", body: "<p>authenticated workspace, no pagination controls</p>"}); return;
      }
      const input = route.request().postDataJSON();
      assert.equal(input.uid, "123"); assert.equal(input.status, 3);
      assert.equal(input.queryType, 1); assert.equal(input.pageFrom, 602131); assert.equal(input.pageSize, 5);
      requested.push(input.page);
      await route.fulfill({json: {success: true, result: {total: 20, feeds: [{feedId: `705962923299679153${input.page}`, desc: "测试", status: 300, publishTime: 1}]}}});
    });
    const committed: number[] = [];
    const options = {startPage: 3, maxPages: 2, signal: new AbortController().signal, onProgress() {}, onPage: async (_videos: unknown, progress: {page: number}) => {committed.push(progress.page);}};
    await scanPinduoduoRejectedPage(page, {uid: "123", name: "创作者"}, "明星说", options);
    assert.deepEqual(requested, [3, 4]); assert.deepEqual(committed, [3, 4]);
    requested.length = 0;
    await assert.rejects(scanPinduoduoRejectedPage(page, {uid: "123", name: "创作者"}, "明星说", {...options, onPage: async () => {throw new Error("Folio conflict");}}), /Folio conflict/);
    assert.deepEqual(requested, [3]);
    requested.length = 0;
    await scanPinduoduoRejectedPage(page, {uid: "123", name: "创作者"}, "明星说", {
      ...options, onPage: async () => true,
    });
    assert.deepEqual(requested, [3], "单条任务完成后不能继续翻页");
  } finally {await browser.close();}
});


test("discovers the site's signed POST client without fixed module or export names", async () => {
  const browser = await chromium.launch({channel: "chromium", headless: true});
  try {
    const page = await browser.newPage();
    await page.evaluate(`(() => {
      const post = async (url, body) => {
        const method = "POST";
        return {total: 1, url, uid: body.uid, method};
      };
      const require = Object.assign(() => ({renamedPost: post, get: () => "GET"}), {
        m: {changedModuleId: function factory() { return "fetch-plugin-webfp"; }},
      });
      Object.assign(window, {webpackChunkmcn: {push: chunk => chunk[2](require)}});
    })()`);
    const result = await requestPinduoduoPageApi(page, "/mms/backbone/mcn/video/query", {uid: "123"});
    assert.equal(result.native, true);
    assert.deepEqual(result.body, {success: true, result: {total: 1, uid: "123", method: "POST", url: "/mms/backbone/mcn/video/query"}});
    await assert.rejects(requestPinduoduoPageApi(page, "/mms/backbone/mcn/video/delete", {}), /不支持/);
  } finally {await browser.close();}
});

test("loads further drama catalog pages with the last topic cursor without scroll controls", async () => {
  const browser = await chromium.launch({channel: "chromium", headless: true});
  try {
    const context = await browser.newContext();
    const cursors: unknown[] = [];
    await context.route("https://mcn.pinduoduo.com/**", async route => {
      if (route.request().method() === "GET") {
        await route.fulfill({contentType: "text/html", body: `<script>fetch('/mms/gaia/topic/list',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({anchor_uid:'123',tab_type:1,page_context:null})})</script>`});return;
      }
      const input = route.request().postDataJSON();cursors.push(input.page_context);
      const next = input.page_context === "next-topic";
      await route.fulfill({json: {success: true, result: {total_count: 2, has_more: !next, topic_list: [{topic_id: next?2:1, title: next?"目标剧":"其他剧", plan_count: 71, page_context: next?"end":"next-topic"}]}}});
    });
    const catalog = createRepairCatalog(context, "123", {signal: new AbortController().signal, onProgress() {}});
    try {assert.deepEqual(await catalog.match("目标剧22"), {dramaTitle: "目标剧", episodeNumber: 22, episodeCount: 71});}
    finally {await catalog.close();}
    assert.deepEqual(cursors, [null, "next-topic"]);
  } finally {await browser.close();}
});

test("refreshes only the exact video ID and closes the lookup tab", async () => {
  const { readRepairPlayback } = await import("../src/repair/collector.js");
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const context = await browser.newContext();
    const match = "7059142404476881848";
    const fresh = "https://media.pddugc.com/fresh.mp4";
    await context.route("https://mcn.pinduoduo.com/**", async route => {
      if (route.request().method() === "GET") {
        await route.fulfill({ contentType: "text/html; charset=utf-8", body: "<button>未通过</button>" });
        return;
      }
      const body = route.request().postDataJSON();
      assert.equal(body.uid, "123");
      assert.equal(body.status, undefined);
      assert.equal(body.startTime, Date.parse("2026-11-29T00:00:00+08:00"));
      const feeds = ["7059142404476881847", match].map(feedId => ({
        feedId, desc: "同名剧 - 第28集", publishTime: 1795967689986, status: 1,
        mediaUrl: feedId === match ? fresh : "https://media.pddugc.com/other.mp4",
      }));
      await route.fulfill({ json: { success: true, result: { total: feeds.length, feeds } } });
    });
    const serial = String((1795967689986 + 28800000) / 86400000 + 25569);
    assert.equal(await readRepairPlayback(context, "123", match, serial, new AbortController().signal), fresh);
    assert.deepEqual(context.pages(), []);
  } finally { await browser.close(); }
});
