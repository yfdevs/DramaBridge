import assert from "node:assert/strict";
import test from "node:test";
import { chromium, type Page } from "playwright";
import { assertPinduoduoDramaTitle, confirmPinduoduoDramaCreation, readPinduoduoCreatedTopicId } from "../../src/app/create-drama-result.js";
import { PinduoduoSubmissionRejected } from "../../src/shared/submission.js";

test("validates the native Chinese-as-two title limit without changing the title", () => {
  assert.doesNotThrow(() => assertPinduoduoDramaTitle("潜龙在渊：十年无花亦无悔"));
  assert.doesNotThrow(() => assertPinduoduoDramaTitle("剧".repeat(23)));
  assert.throws(() => assertPinduoduoDramaTitle("剧".repeat(24)), /最多46字符/);
  assert.throws(() => assertPinduoduoDramaTitle("  "), /不能为空/);
});

test("requires a valid created ID and preserves the platform rejection reason", () => {
  assert.equal(readPinduoduoCreatedTopicId({ success: true, result: 923057962697 }), "923057962697");
  assert.throws(() => readPinduoduoCreatedTopicId({ success: false, errorMsg: "短剧标题重复" }), /短剧标题重复/);
  for (const result of [undefined, null, {}, "", 0, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => readPinduoduoCreatedTopicId({ success: true, result }), /未返回有效短剧ID/);
  }
});

async function fixture(page: Page, handler: string) {
  await page.route("**/*", route => route.fulfill({ body: "" }));
  await page.goto("https://mcn.pinduoduo.com/home/creator/publish?uid=123");
  await page.setContent(`<div id="panel"><input placeholder="请输入短剧的标题" value="测试短剧"><button>确认创建</button></div>
    <script>window.createClicks=0;document.querySelector('button').onclick=async()=>{window.createClicks++;${handler}};</script>`);
  return () => confirmPinduoduoDramaCreation(page, page.locator("#panel"), page.getByPlaceholder("请输入短剧的标题"), "测试短剧", { timeoutMs: 1000 });
}
const send = `await fetch('/mms/gaia/topic/short_play/create',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:'测试短剧',anchor_uid:'123'})});`;

test("returns only after the create response and the form both confirm completion", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    const run = await fixture(page, `${send}setTimeout(()=>document.querySelector('#panel').remove(),200);`);
    await page.route("**/mms/gaia/topic/short_play/create", route => route.fulfill({ json: { success: true, result: "12345" } }));
    assert.equal(await run(), "12345");
  } finally { await browser.close(); }
});

test("reports a transient native validation toast instead of waiting for a hidden form", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    const run = await fixture(page, `const toast=document.createElement('div');toast.textContent='请选择短剧封面';document.body.append(toast);setTimeout(()=>toast.remove(),400);`);
    await assert.rejects(run, /PINDUODUO_DRAMA_CREATE_VALIDATION: 请选择短剧封面/);
  } finally { await browser.close(); }
});

test("does not retry creation when the server created the drama but binding is stuck", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    const run = await fixture(page, send);
    await page.route("**/mms/gaia/topic/short_play/create", route => route.fulfill({ json: { success: true, result: "12345" } }));
    await assert.rejects(run, /短剧已创建（ID=12345）.*禁止重复创建/);
    assert.equal(await page.evaluate(() => (window as unknown as { createClicks: number }).createClicks), 1);
  } finally { await browser.close(); }
});

test("closing the form without a response never confirms creation", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    const run = await fixture(page, `document.querySelector('#panel').remove();`);
    await assert.rejects(run, /PINDUODUO_DRAMA_CREATE_UNCONFIRMED/);
  } finally { await browser.close(); }
});

test("reports the platform rejection even when the form remains visible", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    const run = await fixture(page, send);
    await page.route("**/mms/gaia/topic/short_play/create", route => route.fulfill({ json: { success: false, errorMsg: "该短剧已创建，请勿重复提交" } }));
    await assert.rejects(run, /该短剧已创建，请勿重复提交/);
  } finally { await browser.close(); }
});

test("a network failure is ambiguous and never retries the create action", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    const run = await fixture(page, send.replace("await fetch", "void fetch") + ";");
    await page.route("**/mms/gaia/topic/short_play/create", route => route.abort("connectionreset"));
    await assert.rejects(run, /创建请求网络异常.*禁止直接重复创建/);
    assert.equal(await page.evaluate(() => (window as unknown as { createClicks: number }).createClicks), 1);
  } finally { await browser.close(); }
});

test("HTTP 400 preserves an explicit platform rejection and never clicks create twice", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  try {
    const page = await browser.newPage();
    const run = await fixture(page, send);
    await page.route("**/mms/gaia/topic/short_play/create", route => route.fulfill({ status: 400,
      json: { success: false, errorMsg: "当前账号未完成实名认证" } }));
    await assert.rejects(run, error => error instanceof PinduoduoSubmissionRejected && /实名认证/.test(error.message));
    assert.equal(await page.evaluate(() => (window as unknown as { createClicks: number }).createClicks), 1);
  } finally { await browser.close(); }
});
