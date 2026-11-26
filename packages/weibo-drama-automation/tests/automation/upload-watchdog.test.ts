import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import { waitForWeiboEpisodeUploads } from "../../src/automation/episode-upload.js";
import { waitForWeiboAction } from "../../src/automation/action-result.js";

function uploadPage(count: number, advance = () => {}) {
  const cards = {
    count: async () => count,
    evaluateAll: async () => [{ text: "上传中 0%", complete: false }],
    nth: () => ({ locator: () => ({ count: async () => 0 }) }),
  };
  return {
    locator: (selector: string) => selector === ".expand-btn"
      ? { filter: () => ({ isVisible: async () => false }) }
      : selector === ".video-card" ? cards : { count: async () => 0 },
    waitForTimeout: async () => advance(),
  } as unknown as Page;
}

test("122 cards for 61 episodes fails immediately instead of waiting 120 minutes", async () => {
  await assert.rejects(waitForWeiboEpisodeUploads(uploadPage(122), Array(61).fill("episode.mp4"), {}), /COUNT_INVALID.*122\/61/);
});

test("unchanged upload progress stops after ten minutes", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  await assert.rejects(waitForWeiboEpisodeUploads(uploadPage(1, () => { now += 60_000; }), ["episode.mp4"], {}), /UPLOAD_STALLED/);
  assert.equal(now, 10 * 60_000);
});

test("an unresolved platform action has its own deadline", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const page = {
    locator: () => ({ allInnerTexts: async () => [] }),
    waitForTimeout: async () => { now += 1000; },
  } as unknown as Page;
  await assert.rejects(waitForWeiboAction(page, async () => {}, new Promise(() => {}), { timeoutMs: 2000 }), /ACTION_TIMEOUT/);
});

test("a slow upload that continues progressing is allowed to complete", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const page = uploadPage(1, () => { now += 60_000; });
  const locator = page.locator.bind(page);
  t.mock.method(page, "locator", (selector: string) => {
    if (selector === ".video-card .play-icon") return { count: async () => now >= 12 * 60_000 ? 1 : 0 };
    const result = locator(selector);
    if (selector === ".video-card")
      return { ...result, count: async () => 1, nth: () => ({ locator: () => ({ count: async () => 0 }) }), evaluateAll: async () => [{ percent: now / 60_000, complete: now >= 12 * 60_000 }] };
    return result;
  });
  await waitForWeiboEpisodeUploads(page, ["episode.mp4"], {});
  assert.equal(now, 12 * 60_000);
});


function statusPage(state: () => { text: string; percent?: number; error?: boolean; hiddenError?: boolean; mask?: boolean; play?: boolean }, advance = () => {}) {
  const element = (attributes: Record<string,string>, hidden = false) => ({
    getAttribute: (name: string) => attributes[name] ?? null,
    getClientRects: () => hidden ? [] : [{}],
    ownerDocument: { defaultView: { getComputedStyle: () => ({ visibility: "visible" }) } },
  });
  return {
    locator: (selector: string) => selector === ".expand-btn"
      ? { filter: () => ({ isVisible: async () => false }) }
      : selector === ".video-card" ? {
        count: async () => 1,
        nth: () => ({ locator: () => ({ count: async () => 0 }) }),
        evaluateAll: async (read: (nodes: unknown[]) => unknown) => {
          const current = state();
          return read([{
            textContent: current.text,
            querySelector: () => null,
            querySelectorAll: (selector: string) => selector === ".error-btn" ? current.error ? [element({}, current.hiddenError)] : []
              : selector === ".uploading-mask,.uploading" ? current.mask ? [element({})] : []
              : selector === ".play-icon" ? current.play ? [element({})] : []
              : selector.includes("progressbar") && current.percent !== undefined ? [element({ "aria-valuenow": String(current.percent) })] : [],
          }]);
        },
      } : { count: async () => 0 },
    waitForTimeout: async () => advance(),
  } as unknown as Page;
}

test("completed upload text without a play icon advances to the submit stage", async () => {
  const page=statusPage(() => ({ text:"第1集.mp4 上传完成", error: true, hiddenError: true }));
  await waitForWeiboEpisodeUploads(page,["第1集.mp4"],{});
});

test("the real 100-percent upload mask must disappear before proceeding", async () => {
  let polls = 0;
  const page = statusPage(() => ({text:"第1集",percent:100,mask:polls === 0,play:polls > 0}), () => { polls++; });
  await waitForWeiboEpisodeUploads(page,["第1集.mp4"],{});
  assert.equal(polls,1);
});

test("a play icon cannot override an active processing mask", async () => {
  let polls = 0;
  const page = statusPage(() => ({text:"第1集",percent:100,mask:polls === 0,play:true}), () => { polls++; });
  await waitForWeiboEpisodeUploads(page,["第1集.mp4"],{});
  assert.equal(polls,1);
});

test("100 percent must not bypass server processing, and a real error cannot pass completion", async () => {
  let polls=0;
  const page=statusPage(() => ({ text:polls ? "第1集.mp4" : "第1集.mp4 处理中", percent:100 }), () => { polls++; });
  await waitForWeiboEpisodeUploads(page,["第1集.mp4"],{});
  assert.equal(polls,1);
  const controller=new AbortController();
  const failed=statusPage(() => ({text:"上传完成",error:true}),()=>controller.abort());
  await assert.rejects(waitForWeiboEpisodeUploads(failed,["第1集.mp4"],{signal:controller.signal}), /abort/i);
});
