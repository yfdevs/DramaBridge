import assert from "node:assert/strict";
import {test} from "node:test";
import {chromium} from "playwright";
import {resolveYoutubeBrowserExecutable} from "../src/browser-executable.js";
import {reconcileYoutubeUpload,type YoutubeUploadCheckpoint} from "../src/browser-upload.js";

test("retry completes the original processed draft without selecting or reuploading a file",async t=>{
  const executable=await resolveYoutubeBrowserExecutable().catch(()=>undefined);
  if(!executable)return t.skip("No installed Chrome/Edge");
  const browser=await chromium.launch({executablePath:executable.path,headless:true});
  const channel="UC"+"a".repeat(22),videoId="X87P-eEKD0Q",title="一张旧票断七年情 - 第1集 - MXS";
  const request={file:"Z:/does-not-exist/original.mp4",title,description:"恢复说明",tags:["短剧","第1集"],privacy:"private" as const,
    uploadKey:"original",rightsManagement:true,episode:true};
  const url=`https://studio.youtube.com/channel/${channel}/videos/upload`;
  const draftUrl=url+`?d=ud&udvid=${videoId}&uds=d`;
  const configuration=`<script>window.ytcfg={get:key=>({INNERTUBE_CONTEXT:{client:{clientName:'WEB_CREATOR',clientVersion:'fixture'}},SESSION_INDEX:'0'}[key])};</script>`;
  const drawer=`<ytcp-navigation-drawer><span id="channel-name">MXS-CID</span><a href="/channel/${channel}">频道</a></ytcp-navigation-drawer>`;
  try {
    for(const scenario of ["saved","saved-processing-stale-title","wrong-dialog-id","changed-dialog-title","wrong-api-title","unprocessed","cancelled"]) {
      await t.test(scenario,async()=>{
        const context=await browser.newContext();
        await context.addCookies([{name:"SAPISID",value:"fixture-secret",domain:"studio.youtube.com",path:"/",secure:true}]);
        const page=await context.newPage();
        let saved=false,submittedAt=0,pickers=0,submits=0;
        const checkpoints:YoutubeUploadCheckpoint[]=[],navigations:string[]=[],messages:string[]=[],pageErrors:string[]=[];
        page.on("pageerror",error=>pageErrors.push(error.message));
        page.on("filechooser",()=>pickers++);
        page.on("request",r=>navigations.push(r.url()));
        const thumbnail=`https://i9.ytimg.com/vi/${videoId}/mq2.jpg`;
        await page.route(thumbnail,route=>route.fulfill({status:204,body:""}));
        await page.exposeFunction("finishDraft",async(form:{description:string;tags:string;assetType:string;assetTitle:string;matching:boolean})=>{
          assert.equal(form.description,request.description);assert.equal(form.tags,request.tags.join(","));
          assert.equal(form.assetType,"网络");assert.equal(form.assetTitle,title);assert.equal(form.matching,false,JSON.stringify(form));
          submits++;submittedAt=Date.now();saved=true;
        });
        await page.route(url,route=>route.fulfill({contentType:"text/html; charset=utf-8",body:drawer+configuration}));
        await page.route(draftUrl,route=>route.fulfill({contentType:"text/html; charset=utf-8",body:drawer+configuration+`
          <style>ytcp-uploads-dialog,ytcp-video-metadata-editor-advanced,tp-yt-paper-radio-button{display:block}ytcp-button{display:block;width:400px}</style>
          <ytcp-uploads-dialog>
            <div id="title-textarea"><div contenteditable="true">${scenario==='changed-dialog-title'?'其他标题':title}</div></div>
            <div id="description-textarea"><div contenteditable="true"></div></div>
            <tp-yt-paper-radio-button name="VIDEO_MADE_FOR_KIDS_NOT_MFK" role="radio">不，内容不是面向儿童的</tp-yt-paper-radio-button>
            <ytcp-video-metadata-editor-advanced><div id="tags-container"><input></div></ytcp-video-metadata-editor-advanced>
            <ytcms-video-rights-management-settings style="display:block">
            <select aria-label="上传政策"><option>全球获利</option></select>
            <input type="radio" aria-label="全球" checked>
            <input type="checkbox" aria-label="开启 Content ID 匹配">
            <select aria-label="资产类型"><option>电视剧集</option><option>网络</option></select>
            <input aria-label="剧集标题（必填）" value="旧资产标题">
            </ytcms-video-rights-management-settings>
            <tp-yt-paper-radio-button name="PRIVATE" role="radio">私享</tp-yt-paper-radio-button>
            <ytcp-button id="done-button"><button disabled>保存</button></ytcp-button>
          </ytcp-uploads-dialog>
          <script>
            const dialog=document.querySelector('ytcp-uploads-dialog');
            dialog.videoId='${scenario==='wrong-dialog-id'?'another0001':videoId}';
            const submit=document.querySelector('#done-button button');
            setTimeout(()=>submit.disabled=false,300);
            submit.onclick=()=>window.finishDraft({
              description:document.querySelector('#description-textarea').innerText,
              tags:document.querySelector('#tags-container input').value,
              assetType:document.querySelector('[aria-label="资产类型"]').value,
              assetTitle:document.querySelector('[aria-label="剧集标题（必填）"]').value,
              matching:document.querySelector('[type="checkbox"]').checked,
            }).then(()=>{
              dialog.hidden=true;
              if('${scenario}'==='saved-processing-stale-title')setTimeout(()=>{
                const result=document.createElement('ytcp-uploads-still-processing-dialog');
                result.style.display='block';
                result.innerHTML='<div role="dialog"><h1>正在处理视频</h1><p>系统仍在处理你私享视频的标清 (SD) 画质。</p><img src="https://i9.ytimg.com/vi/${videoId}/mq2.jpg"><div class="video-title">${title}</div><span>正在检查：11% ... 还剩 5 分钟</span><button>关闭</button></div>';
                result.querySelector('button').onclick=()=>{window.processingClosedAt=Date.now();result.remove();};
                document.body.append(result);
              },500);
            });
          </script>`}));
        const endpoint="https://studio.youtube.com/youtubei/v1/creator/get_creator_videos?alt=json";
        await page.route(endpoint,route=>route.fulfill({contentType:"application/json",body:JSON.stringify({videos:[{
          videoId,channelId:channel,title:scenario==='wrong-api-title'||(saved&&scenario==='saved-processing-stale-title')?'不匹配':title,privacy:"VIDEO_PRIVACY_PRIVATE",
          draftStatus:saved?"DRAFT_STATUS_NONE":"DRAFT_STATUS_PRIVATE",status:scenario==='unprocessed'?"VIDEO_STATUS_UPLOADED":"VIDEO_STATUS_PROCESSED",
        }]})}));
        const recovery=reconcileYoutubeUpload(page,channel,videoId,request,async()=>{
          if(pageErrors.length)throw new Error("fixture page error: "+pageErrors.join("; "));
          if(scenario==='cancelled'&&page.url()===draftUrl)throw new Error("task cancelled");
        },async message=>{messages.push(message);},{checkpoint:value=>checkpoints.push(value)});
        if(scenario==='saved'||scenario==='saved-processing-stale-title') {
          let result;
          try {result=await recovery;} catch(error) {throw new Error(JSON.stringify({submits,messages,pageErrors,navigations}),{cause:error});}
          assert.deepEqual(result,{videoId});
          assert.equal(submits,1);assert.ok(Date.now()-submittedAt>=9900);
          assert.deepEqual(checkpoints.map(c=>c.confirmed),[false,true]);
          assert.ok(checkpoints.every(c=>c.videoId===videoId));
          assert.ok(messages.some(message=>message.includes("继续保存")));
          if(scenario==='saved-processing-stale-title') {
            assert.equal(await page.locator('ytcp-uploads-still-processing-dialog').isVisible(),false);
            const closed=await page.evaluate(()=>(window as unknown as {processingClosedAt:number}).processingClosedAt);
            assert.ok(closed>=submittedAt&&closed-submittedAt<9900,"close saved processing popup without waiting for checks");
          }
        } else {
          const error=scenario==='wrong-dialog-id'?/未显示匹配的原草稿编号/:scenario==='changed-dialog-title'?/原草稿标题与任务不一致/:
            scenario==='wrong-api-title'?/完整标题与任务不一致/:scenario==='unprocessed'?/仍为草稿/:/task cancelled/;
          await assert.rejects(recovery,error);
          assert.equal(submits,0);assert.equal(checkpoints.length,0);assert.ok(!page.isClosed());
          if(scenario==='wrong-api-title'||scenario==='unprocessed')assert.ok(!navigations.includes(draftUrl));
        }
        assert.equal(pickers,0,"recovery never opens a file picker");
        assert.ok(navigations.every(path=>[url,draftUrl,endpoint,thumbnail].includes(path)),"no upload creation or media-transfer endpoint is called");
        await context.close();
      });
    }
  } finally {await browser.close();}
});
