import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preparePinduoduoUploadCards, readPlatformUploadFailure } from "../../src/app/approved-shortplay-cycle.js";
import { readPinduoduoPublishBlocker } from "../../src/app/publish-blocker.js";

test("captures the real-name publishing notice before selecting a file and keeps the platform text", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    const notice = "请先在手机端进入多多视频-个人主页-创作者中心，按要求完成实名认证即可发文";
    await page.setContent(`<div role="alert">${notice}</div>`);
    await assert.rejects(preparePinduoduoUploadCards(page, ["missing.mp4"]), error => error instanceof Error && error.message.includes("发布失败：账号未完成实名认证") && error.message.includes(notice));
    const failure = await readPlatformUploadFailure(page, ["missing.mp4"]);
    assert.equal(failure.rejected, true);
    assert.match(failure.reasons[0]!, /实名认证/);
    await page.setContent('<div role="alert">与站内已有短剧重复，全剧不予分发。</div>');
    assert.match((await readPinduoduoPublishBlocker(page))!, /与站内已有短剧重复/);
    await page.setContent('<div hidden>请先完成实名认证</div><div contenteditable="true">请先完成实名认证</div><div>实名认证已完成</div>');
    assert.equal(await readPinduoduoPublishBlocker(page), undefined);
  } finally { await browser.close(); }
});
