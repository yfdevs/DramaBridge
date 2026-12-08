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

test("confirms a delayed agreement once while it remains visible awaiting acknowledgement", async () => {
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
        const dialog=document.createElement('div');
        dialog.innerHTML='<p>请在发布视频前认真阅读并确认同意《拼多多短视频管理规范》</p><span>同意并发布</span><button>不同意</button>';
        document.body.append(dialog);
        dialog.querySelector('span').onclick=async()=>{await fetch('/mms/backbone/mcn/video/publish',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({uid:'123',feeds:[{vid:'v1'}]})});dialog.remove();};
      },1200);
    </script>`);
    let submits = 0;
    await publishAllUploadedVideos(page, () => { submits++; }, { timeoutMs: 5000 });
    assert.equal(submits, 2, "one initial publish click and one agreement click");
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

test("publishes directly when the agreement is absent", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({ body: "" }));
    await page.route("**/mms/backbone/mcn/video/publish", route => route.fulfill({ json: { success: true, result: { feedIds: ["101"] } } }));
    await page.goto("https://mcn.pinduoduo.com/home/creator/publish?uid=123");
    await page.setContent(`<p>文件名：第51集.mp4</p><button onclick="fetch('/mms/backbone/mcn/video/publish',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({uid:'123',feeds:[{vid:'v1'}]})})">一键发布</button>`);
    let submits = 0;
    await publishAllUploadedVideos(page, () => { submits++; }, { timeoutMs: 5000 });
    assert.equal(submits, 1);
  } finally { await browser.close(); }
});
