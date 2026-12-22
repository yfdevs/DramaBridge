import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { runEpisodeInBrowser } from "../src/repair/episode-workflow.js";

test("repeated repair queries reuse one tab without navigating and recheck live identity", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const context = await browser.newContext();
    let navigations = 0, identityReads = 0, phone = "177****4154";
    await context.route("https://mcn.pinduoduo.com/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().isNavigationRequest()) {
        navigations++;
        return route.fulfill({ contentType: "text/html", body: path === "/home/management"
          ? `<script>fetch('/api/cafe/login/user_info',{method:'POST'});fetch('/api/cafe/anchor/list_signed_anchors',{method:'POST',body:JSON.stringify({page:1,page_size:10})})</script>`
          : "<main></main>" });
      }
      const result = path.endsWith("user_info") ? { user_name: phone }
        : path.endsWith("base_info") ? { agency_name: "机构" }
        : path.endsWith("list_signed_anchors")
          ? (identityReads++, { model: [{ anchor_uid: "123", anchor_name: "达人", upload_video: true, permit_operate: true }], page: 1, page_size: 10, total: 1 })
          : { topic_list: [], total_count: 0, has_more: false };
      await route.fulfill({ json: { success: true, result } });
    });
    const options = { accountKey: "a".repeat(64), accountPhone: "17732354154", config: { creatorName: "达人" }, userDataDir: "unused", outputRoot: "unused", checkAccount: async () => {} };
    const run = () => runEpisodeInBrowser({ context, release: async () => {} }, options, { action: "list", uid: "123" });
    await run();
    const firstPage = context.pages()[0];
    const initialNavigations = navigations;
    await run();
    assert.equal(context.pages().length, 1);
    assert.equal(context.pages()[0], firstPage);
    assert.equal(navigations, initialNavigations);
    assert.equal(identityReads, 2);
    phone = "180****1189";
    await assert.rejects(run(), /登录账号.*不一致/);
    assert.equal(navigations, initialNavigations);
  } finally { await browser.close(); }
});
