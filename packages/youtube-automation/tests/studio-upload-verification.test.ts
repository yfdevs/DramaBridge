import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {test} from "node:test";
import {chromium} from "playwright";
import {resolveYoutubeBrowserExecutable} from "../src/browser-executable.js";
import {classifyStudioUpload,verifyYoutubeStudioUpload} from "../src/studio-upload-verification.js";
import {reconcileYoutubeUpload} from "../src/browser-upload.js";

const channel="UC"+"a".repeat(22),videoId="X87P-eEKD0Q";
const expected={rightsManagement:true,title:"一张旧票断七年情 - 第1集 - MXS",privacy:"private" as const};
const saved={videoId,channelId:channel,title:expected.title,privacy:"VIDEO_PRIVACY_PRIVATE",draftStatus:"DRAFT_STATUS_NONE",status:"VIDEO_STATUS_PROCESSED"};

test("Studio metadata distinguishes a persisted upload from drafts and ambiguous results",()=>{
  assert.deepEqual(classifyStudioUpload({status:200,videos:[saved]},channel,videoId,expected),{kind:"confirmed"});
  for(const privacy of ["private","unlisted","public"] as const) {
    assert.equal(classifyStudioUpload({status:200,videos:[{...saved,privacy:`VIDEO_PRIVACY_${privacy.toUpperCase()}`}]},channel,videoId,{...expected,privacy}).kind,"confirmed");
  }
  for(const field of ["videoId","channelId","title","privacy","draftStatus","status"] as const) {
    const incomplete={...saved};delete (incomplete as Partial<typeof saved>)[field];
    assert.equal(classifyStudioUpload({status:200,videos:[incomplete]},channel,videoId,expected).kind,"unavailable",field);
  }
  for(const patch of [{channelId:"UC"+"b".repeat(22)},{title:"不匹配"},{privacy:"VIDEO_PRIVACY_PUBLIC"},
    {draftStatus:"DRAFT_STATUS_PRIVATE"},{status:"VIDEO_STATUS_REJECTED"},{status:"VIDEO_STATUS_FAILED"},{status:"VIDEO_STATUS_DELETED"}])
    assert.equal(classifyStudioUpload({status:200,videos:[{...saved,...patch}]},channel,videoId,expected).kind,"blocked");
  for(const patch of [{status:"VIDEO_STATUS_UPLOADED"},{status:"NEW_STATUS"},{draftStatus:"NEW_DRAFT_ENUM"},{draftStatus:"DRAFT_STATUS_UNKNOWN"}])
    assert.equal(classifyStudioUpload({status:200,videos:[{...saved,...patch}]},channel,videoId,expected).kind,"unavailable");
  const resumable=classifyStudioUpload({status:200,videos:[{...saved,draftStatus:"DRAFT_STATUS_PRIVATE"}]},channel,videoId,expected);
  assert.ok(resumable.kind==="blocked"&&resumable.canResume);
  const transferring=classifyStudioUpload({status:200,videos:[{...saved,draftStatus:"DRAFT_STATUS_PRIVATE",status:"VIDEO_STATUS_UPLOADED"}]},channel,videoId,expected);
  assert.ok(transferring.kind==="blocked"&&!transferring.canResume);
  for(const videos of [[],[saved,saved],[{...saved,videoId:"another0001"}]])
    assert.equal(classifyStudioUpload({status:200,videos},channel,videoId,expected).kind,"unavailable");
  for(const status of [401,403,404,408,429,500,503])
    assert.equal(classifyStudioUpload({status,videos:[saved]},channel,videoId,expected).kind,"unavailable");
});

test("Studio read requests use the selected browser identity and confirm without UI clicks",async t=>{
  const executable=await resolveYoutubeBrowserExecutable().catch(()=>undefined);
  if(!executable)return t.skip("No installed Chrome/Edge");
  const browser=await chromium.launch({executablePath:executable.path,headless:true});
  const context=await browser.newContext();
  await context.addCookies([{name:"SAPISID",value:"fixture-secret",domain:"studio.youtube.com",path:"/",secure:true}]);
  const page=await context.newPage(),url=`https://studio.youtube.com/channel/${channel}/videos/upload`;
  const endpoint="https://studio.youtube.com/youtubei/v1/creator/get_creator_videos?alt=json";
  let status=200,response:unknown={videos:[saved]},calls=0,transient=false,pendingSave=false;
  const requests:string[]=[],messages:string[]=[];
  try {
    await page.route(url,route=>route.fulfill({contentType:"text/html; charset=utf-8",body:`
      <ytcp-navigation-drawer><span id="channel-name">MXS-CID</span><a href="/channel/${channel}">频道</a></ytcp-navigation-drawer>
      <script>window.clicked=0;document.addEventListener('click',()=>window.clicked++);
        window.ytcfg={get:key=>({INNERTUBE_CONTEXT:{client:{clientName:'WEB_CREATOR',clientVersion:'fixture-version'}},
          SESSION_INDEX:'2',DELEGATED_SESSION_ID:'100000000000000000000',INNERTUBE_CONTEXT_HL:'zh-CN'}[key])};
      </script>`}));
    await page.route(endpoint,async route=>{
      calls++;
      const request=route.request(),body=request.postDataJSON(),headers=request.headers();
      assert.equal(request.method(),"POST");
      assert.deepEqual(body.videoIds,[videoId]);
      assert.equal(body.failOnError,true);assert.equal(body.criticalRead,true);
      assert.deepEqual(body.mask,{videoId:true,channelId:true,title:true,privacy:true,draftStatus:true,status:true});
      assert.equal(body.context.client.clientName,"WEB_CREATOR");
      assert.equal(body.context.client.clientVersion,"fixture-version");
      assert.equal(body.context.user.onBehalfOfUser,"100000000000000000000");
      assert.equal(headers["x-goog-authuser"],"2");assert.equal(headers["x-goog-pageid"],body.context.user.onBehalfOfUser);
      assert.equal(headers["x-origin"],"https://studio.youtube.com");
      const match=/^SAPISIDHASH (\d+)_([a-f0-9]{40})$/.exec(headers.authorization);
      assert.ok(match);assert.equal(match[2],createHash('sha1').update(`${match[1]} fixture-secret https://studio.youtube.com`).digest('hex'));
      assert.ok(!JSON.stringify(body).includes("fixture-secret"));
      const payload=pendingSave&&calls===1 ? {videos:[{...saved,draftStatus:"DRAFT_STATUS_PRIVATE"}]} : response;
      await route.fulfill({status:transient&&calls===1?503:status,contentType:"application/json",body:JSON.stringify(payload)});
    });
    page.on("request",request=>requests.push(request.url()));
    await t.test("reconciliation confirms from the data response without touching list controls",async()=>{
      assert.deepEqual(await reconcileYoutubeUpload(page,channel,videoId,{...expected,file:"unused",description:"",tags:[],uploadKey:"original"},async()=>{},async message=>{messages.push(message);}),{videoId});
      assert.equal(calls,1);assert.equal(await page.evaluate(()=> (window as unknown as {clicked:number}).clicked),0);
      assert.ok(requests.every(request=>request===url||request===endpoint));
      assert.ok(!messages.some(message=>message.includes("列表第")));
    });
    await t.test("a transient service error retries only the read endpoint",async()=>{
      calls=0;transient=true;
      assert.equal((await verifyYoutubeStudioUpload(page,channel,videoId,expected,async()=>{})).kind,"confirmed");
      assert.equal(calls,2);transient=false;
    });
    await t.test("a permission error falls back without repeated unauthorized requests",async()=>{
      calls=0;status=403;
      const result=await verifyYoutubeStudioUpload(page,channel,videoId,expected,async()=>{});
      assert.equal(result.kind,"unavailable");assert.ok(!JSON.stringify(result).includes("fixture-secret"));
      assert.equal(calls,1);status=200;
    });
    await t.test("the first read can precede an in-flight save without causing a false draft failure",async()=>{
      calls=0;pendingSave=true;
      assert.equal((await verifyYoutubeStudioUpload(page,channel,videoId,expected,async()=>{},{waitForSave:true})).kind,"confirmed");
      assert.equal(calls,2);pendingSave=false;
    });
    await t.test("schema drift does not count as confirmation",async()=>{
      response={items:[saved],access_token:"must-not-leave-the-page"};
      const result=await verifyYoutubeStudioUpload(page,channel,videoId,expected,async()=>{});
      assert.equal(result.kind,"unavailable");assert.ok(!JSON.stringify(result).includes("must-not-leave-the-page"));
      response={videos:[saved]};
    });
    await t.test("confirmed draft and mismatched metadata stop recovery before UI fallback",async()=>{
      response={videos:[{...saved,draftStatus:"DRAFT_STATUS_PRIVATE"}]};
      await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,{...expected,file:"unused",description:"",tags:[],uploadKey:"original"},async()=>{}),/数据接口确认原视频仍为草稿/);
      assert.equal(await page.evaluate(()=> (window as unknown as {clicked:number}).clicked),0);
      calls=0;
      assert.equal((await verifyYoutubeStudioUpload(page,channel,videoId,expected,async()=>{},{waitForSave:true})).kind,"unavailable",
        "immediately after submit, a slow save is left to the independent saved-result UI instead of being declared a failed draft");
      assert.equal(calls,3);
      response={videos:[saved]};
    });
    await t.test("transfer-only recovery uses the original ID, never filling or publishing a draft",async()=>{
      const request={...expected,rightsManagement:false,file:"unused",description:"",tags:[],uploadKey:"original"};
      const draft={...saved,title:"Studio filename",draftStatus:"DRAFT_STATUS_PRIVATE"};
      const recovery={checkpoint:()=>assert.fail("unexpected draft edit")};
      for (const status of ["VIDEO_STATUS_PROCESSING","VIDEO_STATUS_PROCESSED"]) {
        response={videos:[{...draft,status}]};
        assert.deepEqual(await reconcileYoutubeUpload(page,channel,videoId,request,async()=>{},undefined,recovery),{videoId});
        assert.equal(await page.evaluate(()=> (window as unknown as {clicked:number}).clicked),0);
      }
      for (const patch of [{status:"VIDEO_STATUS_UPLOADING"},{status:"VIDEO_STATUS_FAILED"},{channelId:"UC"+"b".repeat(22)}]) {
        response={videos:[{...draft,...patch}]};
        await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{},undefined,recovery),/已停止重复上传/);
      }
      response={videos:[saved]};
    });
    await t.test("rights-managed retries never accept an unfinished public draft",async()=>{
      const request={...expected,privacy:"public" as const,file:"unused",description:"",tags:[],uploadKey:"original"};
      const draft={...saved,draftStatus:"DRAFT_STATUS_PUBLIC",status:"VIDEO_STATUS_UPLOADED"};
      const recovery={checkpoint:()=>assert.fail("unexpected submit")};
      response={videos:[draft]};
      await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{}),/仍为草稿/);
      for(const status of ["VIDEO_STATUS_UPLOADING","VIDEO_STATUS_UPLOADED","VIDEO_STATUS_PROCESSING"]) {
        response={videos:[{...draft,status}]};
        await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{},undefined,recovery),/仍为草稿/);
      }
      for(const patch of [{status:"VIDEO_STATUS_FAILED"},{status:"NEW_STATUS"},{title:"其他视频"},{channelId:"UC"+"b".repeat(22)}]) {
        response={videos:[{...draft,...patch}]};
        await assert.rejects(reconcileYoutubeUpload(page,channel,videoId,request,async()=>{},undefined,recovery),/已停止重复上传/);
      }
      response={videos:[saved]};
    });
    await t.test("cancellation after the response cannot produce a confirmation",async()=>{
      let activeChecks=0;
      await assert.rejects(verifyYoutubeStudioUpload(page,channel,videoId,expected,async()=>{if(++activeChecks===2)throw new Error("task cancelled");}),/task cancelled/);
    });
    await t.test("missing cookies never cause an anonymous verification request",async()=>{
      await context.clearCookies();calls=0;
      assert.equal((await verifyYoutubeStudioUpload(page,channel,videoId,expected,async()=>{})).kind,"unavailable");
      assert.equal(calls,0);
    });
  } finally {await browser.close();}
});
