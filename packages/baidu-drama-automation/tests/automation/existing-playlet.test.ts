import assert from "node:assert/strict";
import test from "node:test";
import { chromium, type BrowserContext } from "playwright";
import { normalizeClaimedBaiduDramaTask } from "../../src/api/task.js";
import { runBaiduDramaTask } from "../../src/app/runtime.js";
import { checkBaiduDramaTitle } from "../../src/automation/existing-playlet.js";
import { BAIDU_DRAMA_CONTENT_URL } from "../../src/shared/constants.js";

function searchResult(titles: string[], currentPage = 1, totalCount = titles.length, pageSize = 50) {
  return { errno: 0, data: {
    list: titles.map(title => ({ type: "playlet_set", title })),
    page: { currentPage, totalCount, pageSize, totalPage: Math.ceil(totalCount / pageSize) },
  } };
}

async function serveSearch(context: BrowserContext, reply: (page: number) => unknown) {
  const searches: URL[] = [];
  const documents: string[] = [];
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (route.request().isNavigationRequest()) {
      documents.push(url.href);
      return route.fulfill({ contentType: "text/html", body: "<html></html>" });
    }
    if (url.pathname !== "/pcui/article/lists") return route.abort();
    searches.push(url);
    const json = reply(Number(url.searchParams.get("currentPage")));
    if (json === undefined) return route.fulfill({ contentType: "text/html", body: "login required" });
    return route.fulfill({ json });
  });
  return { searches, documents };
}

test("a duplicate on page two fails once before downloads and creation, using the actual publish title", async t => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const basePage = await context.newPage();
  const title = "月光 & 山海，第二部+";
  const { searches, documents } = await serveSearch(basePage.context(), page =>
    page === 1 ? searchResult(["月光", title + "续集"], 1, 3, 2) : searchResult([title], 2, 3, 2));
  const task = normalizeClaimedBaiduDramaTask({
    accountTaskId: 123, workerId: "worker", attemptCount: 3, originalTitle: "原始剧名",
    payloadJson: { baiduPlaylet: { title, summary: "简介", episodeCount: 1, audienceType: "男频",
      secondaryCategory: "都市", updateStatus: "已完结", productionOrganization: "制作公司",
      productionCost: { amountWan: 1 }, baiduPanResourceLink: "https://pan.baidu.com/s/example" } },
  });
  const reports: Array<{ url: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    reports.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({ code: 0, data: true });
  });
  let downloads = 0;
  const states: string[] = [];
  await runBaiduDramaTask(basePage, task, {
    apiConfig: { baseUrl: "https://backend.test" },
    ensureBaiduNetdiskResource: async () => { downloads++; throw new Error("unexpected download"); },
    baiduNetdiskDownloadRetryAttempts: 1,
  }, lastTask => states.push(lastTask.status));
  assert.deepEqual(documents, [BAIDU_DRAMA_CONTENT_URL]);
  assert.deepEqual(searches.map(url => url.searchParams.get("currentPage")), ["1", "2"]);
  for (const url of searches) {
    assert.equal(url.origin, "https://duanju.baidu.com");
    assert.equal(url.searchParams.get("search"), title);
    assert.equal(url.searchParams.get("type"), "video_set");
    assert.equal(url.searchParams.get("platform_type"), "playlet");
    assert.equal(url.searchParams.get("is_playlet"), "1");
    assert.equal(url.searchParams.get("collection"), "");
  }
  assert.equal(downloads, 0);
  assert.deepEqual(states, ["running", "failed"]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]!.url, "https://backend.test/dramaAiRpa/baidu/rpa/report");
  const { taskId, workerId, attemptCount, success, errorMessage } = reports[0]!.body;
  assert.deepEqual({ taskId, workerId, attemptCount, success }, { taskId: 123, workerId: "worker", attemptCount: 3, success: false });
  assert.ok(String(errorMessage).includes(`已存在同名短剧《${title}》`), String(errorMessage));
  assert.match(String(errorMessage), /BAIDU_DRAMA_ALREADY_EXISTS/);
  assert.equal(basePage.context().pages().length, 1);
});

test("matching is exact, including punctuation, internal spaces and case", async t => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  let titles = ["风起，山海 AB续集", "风起,山海 AB", "风起，山海AB", "风起，山海 ab", "风起"];
  await serveSearch(page.context(), () => searchResult(titles));
  await checkBaiduDramaTitle(page, "风起，山海 AB");
  titles = [];
  await checkBaiduDramaTitle(page, "风起，山海 AB");
  titles = [" 风起，山海 AB "];
  await assert.rejects(checkBaiduDramaTitle(page, "风起，山海 AB"), /BAIDU_DRAMA_ALREADY_EXISTS/);
});

test("failed, incomplete or inconsistent searches cannot authorize a new drama or claim a duplicate", async t => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  let response: unknown;
  await serveSearch(page.context(), () => response);
  for (response of [
    undefined, { errno: 100, errmsg: "do-not-log", data: searchResult(["剧名"]).data },
    { errno: 0, data: {} }, searchResult([""]), searchResult([], 1, 1),
    searchResult(["其他"], 2, 2, 1), searchResult(["其他"], 1, 2, 1),
  ]) {
    await assert.rejects(checkBaiduDramaTitle(page, "剧名"), error => {
      assert.match(String(error), /BAIDU_DRAMA_LOOKUP_FAILED/);
      assert.doesNotMatch(String(error), /ALREADY_EXISTS|do-not-log/);
      return true;
    });
  }
});
