import assert from "node:assert/strict";
import {test} from "node:test";
import {chromium} from "playwright";
import {resolveYoutubeBrowserExecutable} from "../src/browser-executable.js";
import {reconcileYoutubeUpload} from "../src/browser-upload.js";

test("upload recovery reads persisted details instead of trusting the first list page", async t => {
  const executable = await resolveYoutubeBrowserExecutable().catch(() => undefined);
  if (!executable) return t.skip("No installed Chrome/Edge");
  const browser = await chromium.launch({executablePath:executable.path,headless:true});
  const channel = "UC" + "a".repeat(22), otherChannel = "UC" + "b".repeat(22);
  const videoId = "X87P-eEKD0Q";
  const request = {file:"unused.mp4",title:"完整标题包含列表未显示的尾部",description:"",tags:[],privacy:"private" as const,uploadKey:"original",rightsManagement:true};
  const listUrl = `https://studio.youtube.com/channel/${channel}/videos/upload`;
  const editUrl = `https://studio.youtube.com/video/${videoId}/edit`;
  const page = await browser.newPage();
  const navigation:string[] = [], methods:string[] = [];
  page.on("request", request => { methods.push(request.method()); navigation.push(request.url()); });
  let owner = channel, title = request.title, privacy = "私享", disabled = true, draft = false, dialog = false, providerError = false;
  try {
    await page.route(listUrl, route => route.fulfill({contentType:"text/html; charset=utf-8",body:`
      <ytcp-navigation-drawer><span id="channel-name">正确频道</span><a href="/channel/${channel}">频道</a></ytcp-navigation-drawer>
      <ytcp-video-row><a href="/video/${videoId}/edit">${request.title}</a>
      <div class="description">私享</div><div class="tablecell-visibility"><span>公开</span></div></ytcp-video-row>`}));
    await page.route(editUrl, route => route.fulfill({contentType:"text/html; charset=utf-8",body:`
      <style>ytcp-video-details-section,ytcp-navigation-drawer,ytcp-video-metadata-visibility,ytcp-uploads-dialog{display:block}</style>
      <ytcp-navigation-drawer><a href="/channel/${owner}/videos">频道内容</a></ytcp-navigation-drawer>
      ${dialog ? '<ytcp-uploads-dialog>继续编辑草稿</ytcp-uploads-dialog>' : ''}
      ${providerError ? '<p>糟糕，出了点问题。</p>' : ''}
      <ytcp-video-details-section ${providerError ? 'style="display:none"' : ''}>
        <div id="title-textarea"><div contenteditable="true">${title}</div></div>
        <ytcp-video-metadata-visibility><div id="visibility-text">${privacy}</div>${draft ? '<span>草稿</span>' : ''}</ytcp-video-metadata-visibility>
        <div id="save"><button ${disabled ? 'disabled' : ''}>保存</button></div>
        <a href="https://youtu.be/${videoId}">视频链接</a>
      </ytcp-video-details-section>`}));
    await t.test("same ID in the list with the wrong privacy never passes via description text", async () => {
      const messages:string[] = [];
      assert.deepEqual(await reconcileYoutubeUpload(page,channel,videoId,request,async()=>{},async message=>{messages.push(message);}),{videoId});
      assert.equal(page.url(),editUrl);
      assert.ok(messages.some(message=>message.includes("按编号")));
    });
    // Advance only the caller's deadline to exercise negative states without
    // spending 30 seconds per fixture. The browser DOM uses its own real clock.
    let now = 0;
    t.mock.method(Date,"now",()=>now+=10_000);
    await t.test("a different owning channel blocks confirmation", async () => {
      owner = otherChannel;
      await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{}),/所属频道.*不同/);
      owner = channel;
    });
    await t.test("title mismatch is retained and described", async () => {
      title = "另一个标题";
      await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{}),/完整标题.*不一致/);
      title = request.title;
    });
    await t.test("privacy mismatch is retained and described", async () => {
      privacy = "公开";
      await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{}),/公开范围.*不一致/);
      privacy = "私享";
    });
    await t.test("draft labels and an open upload workflow cannot pass as saved", async () => {
      draft = true;
      await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{}),/仍为草稿/);
      draft = false; dialog = true;
      await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{}),/仍在上传或草稿流程/);
      dialog = false;
    });
    await t.test("pending edits cannot pass as saved", async () => {
      disabled = false;
      await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{}),/待保存的更改/);
      disabled = true;
    });
    await t.test("a Studio error page is reported explicitly instead of as a loading timeout", async () => {
      providerError = true;
      await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{}),/Studio 返回.*错误页.*不能据此认定视频未保存/);
      providerError = false;
    });
    await t.test("cancellation during detail verification propagates", async () => {
      let checkingDetails = false;
      await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{
        if(checkingDetails && page.url()===editUrl) throw new Error("task cancelled");
      },async message=>{checkingDetails=message.includes("按编号");}),/task cancelled/);
    });
    assert.ok(!page.isClosed(),"failed verification leaves the page open");
    assert.ok(methods.every(method=>method==="GET"),"recovery never uploads media or saves changes");
    assert.ok(navigation.every(url=>url===listUrl||url===editUrl));
  } finally { await browser.close(); }
});
