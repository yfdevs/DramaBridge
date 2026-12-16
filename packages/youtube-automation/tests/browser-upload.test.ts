import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { selectYoutubeVideo, uploadYoutubeInBrowser, waitForYoutubeUploadInput, youtubeUploadPercent, type YoutubeUploadCheckpoint } from "../src/browser-upload.js";

test("verification navigation losing the file rechecks the channel before resending", async () => {
  let listener: (frame: unknown)=>void = ()=>{};
  let sends = 0, checks = 0, removed = false, transfers = 0;
  const frame = {};
  const input = {waitFor:async()=>{},setInputFiles:async()=>{throw new Error('must click the component');}};
  const chooser = {element:()=>({evaluate:async()=>({name:'video.mp4',size:123})}),setFiles:async()=>{
    sends++;
    assert.equal(transfers, sends, "the retry guard must be set before the chooser receives the file");
    if (sends === 1) listener(frame);
    else assert.equal(checks,1);
  }};
  const page = {
    addLocatorHandler:async()=>{},removeLocatorHandler:async()=>{},getByText:()=>({first:()=>({isVisible:async()=>false})}),
    waitForEvent:async(name:string)=>{assert.equal(name,'filechooser');return chooser;},
    on: (_:string,fn:typeof listener)=>{listener=fn;},off:()=>{removed=true;},mainFrame:()=>frame,isClosed:()=>false,
    locator:(selector:string):any=>{
      if (selector.includes('#title-textarea')) return {waitFor:async()=>{
        if(sends<2)throw Object.assign(new Error('verification'),{name:'TimeoutError'});
      }};
      if(selector.includes('#select-files-button'))return {getByRole:()=>({click:async()=>{}})};
      if(selector==='ytcp-uploads-file-picker')return {isVisible:async()=>true,locator:()=>({evaluateAll:async()=>true})};
      return {first:()=>input};
    },
  };
  await selectYoutubeVideo(page as never,'video.mp4',{
    beforeFileTransfer:()=>{transfers++;},
    assertActive:async()=>{},progress:async()=>{},revalidateChannel:async()=>{checks++;},
  });
  assert.equal(sends,2);
  assert.equal(checks,1);
  assert.ok(removed);
});

test("file selection resumes after verification rebuilds the hidden picker", async () => {
  let attempts = 0, activeChecks = 0;
  const picker = {waitFor: async (options: {state: string}) => {
    assert.equal(options.state, "attached");
    if (++attempts < 3) throw Object.assign(new Error("verification pending"), {name:"TimeoutError"});
  }};
  const page = {isClosed:()=>false, locator:(selector:string)=>{
    assert.match(selector, /accept\*="video"/);
    return {first:()=>picker};
  }};
  const result = await waitForYoutubeUploadInput(page as never, {
    assertActive:async()=>{activeChecks++;}, progress:async()=>{},
  });
  assert.equal(result,picker);
  assert.equal(attempts,3);
  assert.equal(activeChecks,3);
});

test("waiting for verification times out and respects task cancellation", async t => {
  let now = 0;
  t.mock.method(Date,"now",()=>now);
  const page = {isClosed:()=>false,locator:()=>({first:()=>({waitFor:async()=>{
    now += 60_000;
    throw Object.assign(new Error("pending"),{name:"TimeoutError"});
  }})})};
  const host = {assertActive:async()=>{},progress:async()=>{}};
  await assert.rejects(waitForYoutubeUploadInput(page as never,host),/选择入口超时/);
  await assert.rejects(waitForYoutubeUploadInput(page as never,{
    ...host,assertActive:async()=>{throw new Error("cancelled");},
  }),/cancelled/);
});

test("browser accounts migrate safely and the browser pipeline needs no OAuth", async () => {
  await promisify(execFile)(process.platform === "win32" ? "python" : "python3", ["-X","utf8","-B",
    fileURLToPath(new URL("../python/tests/test_browser_upload.py", import.meta.url))], {timeout:25000,windowsHide:true});
});

test("upload percentages come from upload status, not checks or processing", () => {
  assert.equal(youtubeUploadPercent("正在上传 42%"),42);
  assert.equal(youtubeUploadPercent("正在上传，已完成 100% ... "),100);
  assert.equal(youtubeUploadPercent("上传完毕 ... 正在检查：4%"),undefined);
  assert.equal(youtubeUploadPercent("Uploading 87%"),87);
  assert.equal(youtubeUploadPercent("Checks 90%"),undefined);
});

test("browser upload requires saved-result verification and ten seconds after final submit", async t => {
  let now = 1000, submitted = 0, verified = false, filledFile = "";
  const clicked:string[] = [], filled:string[] = [];
  let failAudience = false, hasRights = true;
  t.mock.method(Date,"now",()=>now);
  const checkpoints: YoutubeUploadCheckpoint[] = [];
  const control = (selector = ""): any => ({
    click: async () => {
      clicked.push(selector);
      if(failAudience && selector.includes('VIDEO_MADE_FOR_KIDS_NOT_MFK'))throw new Error('audience blocked');
      if(selector === "#done-button") submitted = now;
    },
    fill: async () => {filled.push(selector);}, press: async () => {},
    waitFor: async () => { if (selector === "ytcp-video-row" || selector === "processing close") throw new Error("no matching result"); },
    setInputFiles: async (file:string) => {filledFile=file;},
    filter() {return this;}, first() {return this;}, or() {return this;}, and() {return this;}, isChecked:async()=>true,
    count: async () => selector === "choice" || selector === "radio" ? 1 : 0,
    locator: (value:string) => control(value), getByRole: (role:string) => control(selector.includes("still-processing-dialog") ? "processing close" : role==="combobox" ? "choice" : role), getByText: () => control(),
    innerText: async () => "上传完成",
    evaluate: async () => selector === "ytcp-uploads-dialog" ? {badge:"上传完毕"} : selector === "choice",
    evaluateAll: async () => ["https://youtu.be/abcdefghijk"],
    isVisible: async () => selector === "ytcms-video-rights-management-settings" ? hasRights : selector !== "processing close",
  });
  const page = {on:()=>{},off:()=>{},isClosed:()=>false,getByRole:()=>control(),getByText:()=>control(),locator:(selector:string)=>control(selector),
    context:()=>({newPage:async()=>{throw new Error('上传结果待核对 abcdefghijk');}}),
    goto:async(url:string)=>{const parsed=new URL(url);assert.equal(parsed.searchParams.get('d'),'ud');assert.equal(parsed.searchParams.get('filter'),'[]');assert.deepEqual(JSON.parse(parsed.searchParams.get('sort')!),{columnType:'date',sortOrder:'DESCENDING'});},
    addLocatorHandler:async()=>{},removeLocatorHandler:async()=>{},
    waitForEvent:async()=>({setFiles:async(file:string)=>{filledFile=file;},element:()=>({evaluate:async()=>({name:'video.mp4',size:123})})}),
    waitForTimeout:async(ms:number)=>{now+=ms;},
    waitForFunction: async () => {verified=true;now+=200;},
  };
  const host = {channelId:'UC'+'a'.repeat(22),revalidateChannel:async()=>{},assertActive:async()=>{},progress:async()=>{},checkpoint:(value:YoutubeUploadCheckpoint)=>checkpoints.push(value)};
  const request = {file:"/task/video.mp4",title:"test",description:"",tags:[],privacy:"private" as const,uploadKey:"one",rightsManagement:true};
  assert.deepEqual(await uploadYoutubeInBrowser(page as never,request,host),{videoId:"abcdefghijk"});
  assert.equal(filledFile,request.file);
  assert.ok(clicked.includes('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]'));
  assert.ok(!filled.includes('#description-textarea [contenteditable="true"]'));
  assert.ok(verified);
  assert.ok(now-submitted>=10_000);
  assert.deepEqual(checkpoints.map(value=>value.confirmed),[false,true]);
  checkpoints.length=0;
  failAudience=true;
  await assert.rejects(uploadYoutubeInBrowser(page as never,request,host),/audience blocked/);
  assert.deepEqual(checkpoints.map(value=>value.confirmed),[false],"draft is recorded before metadata can fail");
  failAudience=false;
  checkpoints.length=0;
  await assert.rejects(uploadYoutubeInBrowser({...page,waitForTimeout:async()=>{throw new Error("cancelled during settle");}} as never,request,host),/cancelled during settle/);
  assert.deepEqual(checkpoints.map(value=>value.confirmed),[false],"confirmation is not persisted before the settle buffer finishes");
  checkpoints.length=0;
  await assert.rejects(uploadYoutubeInBrowser({...page,waitForFunction:async()=>{throw new Error("not saved");}} as never,request,host),/上传结果待核对.*abcdefghijk/);
  assert.deepEqual(checkpoints.map(value=>value.confirmed),[false]);
  checkpoints.length=0;
  verified=false;
  const apiPage={...page,evaluate:async()=>({status:200,videos:[{
    videoId:"abcdefghijk",channelId:"UC"+"a".repeat(22),title:request.title,privacy:"VIDEO_PRIVACY_PRIVATE",
    draftStatus:"DRAFT_STATUS_NONE",status:"VIDEO_STATUS_PROCESSED",
  }]}),waitForFunction:async()=>{throw new Error("API-confirmed upload must not wait for saved-result UI");}};
  const apiResult=await uploadYoutubeInBrowser(apiPage as never,request,{...host,channelId:"UC"+"a".repeat(22)});
  assert.deepEqual(apiResult,{videoId:"abcdefghijk"});
  assert.equal(verified,false);
  assert.ok(now-submitted>=10_000,"API confirmation still observes the final-submit settle buffer");
  assert.deepEqual(checkpoints.map(value=>value.confirmed),[false,true]);
  hasRights=false;
  submitted=0;
  checkpoints.length=0;
  await assert.rejects(uploadYoutubeInBrowser(page as never,request,host),/未显示权利管理步骤/);
  assert.equal(submitted,0);
  assert.deepEqual(checkpoints.map(value=>value.confirmed),[false]);
});
