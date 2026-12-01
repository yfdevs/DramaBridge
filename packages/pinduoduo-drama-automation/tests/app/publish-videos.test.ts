import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { publishAllUploadedVideos, verifyPinduoduoPublishResponse } from "../../src/app/publish-videos.js";

test("requires all unique acknowledged video IDs and rejects binding warnings", () => {
  assert.doesNotThrow(() => verifyPinduoduoPublishResponse({ success: true, result: { feedIds: ["101", "102"] } }, 2));
  for (const result of [{ feedIds: ["101"] }, { feedIds: ["101", "101"] }, { feedIds: ["101", "102"], warnCode: 400014, warnMsg: "短剧绑定失败" }]) {
    assert.throws(() => verifyPinduoduoPublishResponse({ success: true, result }, 2));
  }
  assert.throws(() => verifyPinduoduoPublishResponse({ success: false, errorMsg: "平台拒绝" }, 2), /平台拒绝/);
});

test("handles a delayed agreement and waits for the publish acknowledgement", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({ body: "" }));
    await page.route("**/mms/backbone/mcn/video/publish", async route => {
      await new Promise(resolve => setTimeout(resolve, 500));
      await route.fulfill({ json: { success: true, result: { feedIds: ["101"] } } });
    });
    await page.goto("https://mcn.pinduoduo.com/home/creator/publish?uid=123");
    await page.setContent(`<p>文件名：第51集.mp4</p><button id="submit">一键发布</button><script>
      document.querySelector('#submit').onclick=()=>setTimeout(()=>{
        const button=document.createElement('button');button.textContent='同意并发布';document.body.append(button);
        button.onclick=async()=>{button.remove();await fetch('/mms/backbone/mcn/video/publish',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({uid:'123',feeds:[{vid:'v1'}]})});};
      },1200);
    </script>`);
    await publishAllUploadedVideos(page, undefined, { timeoutMs: 5000 });
    assert.equal(await page.getByRole("button", { name: "同意并发布" }).count(), 0);
  } finally { await browser.close(); }
});

test("a disabled button and unrelated success text never confirm a failed request", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({ body: "" }));
    await page.route("**/mms/backbone/mcn/video/publish", route => route.fulfill({ json: { success: false, errorMsg: "今日发布数量已达上限" } }));
    await page.goto("https://mcn.pinduoduo.com/home/creator/publish?uid=123");
    await page.setContent(`<p>文件名：第51集.mp4</p><div>历史记录：已发布</div><button onclick="this.disabled=true;fetch('/mms/backbone/mcn/video/publish',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({uid:'123',feeds:[{vid:'v1'}]})})">一键发布</button>`);
    await assert.rejects(() => publishAllUploadedVideos(page, undefined, { timeoutMs: 5000 }), /今日发布数量已达上限/);
  } finally { await browser.close(); }
});
