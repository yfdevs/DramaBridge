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
