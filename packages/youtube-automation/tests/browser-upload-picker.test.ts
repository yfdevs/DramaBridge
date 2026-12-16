import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {chromium} from "playwright";
import {resolveYoutubeBrowserExecutable} from "../src/browser-executable.js";
import {reconcileYoutubeUpload,selectYoutubeVideo,uploadYoutubeInBrowser,type YoutubeUploadCheckpoint} from "../src/browser-upload.js";

test("retry recovers the saved first episode by ID, title and visibility without opening an upload", async t => {
  const executable = await resolveYoutubeBrowserExecutable().catch(()=>undefined);
  if (!executable) return t.skip("No installed Chrome/Edge");
  const browser = await chromium.launch({executablePath:executable.path, headless:true});
  try {
    const page = await browser.newPage();
    const channel = "UC" + "a".repeat(22);
    const videoId = "QySfNAY7yZQ";
    const title = "封顶前夕见人心-MXS-第1集";
    await page.route(`https://studio.youtube.com/channel/${channel}/videos/upload`, route => route.fulfill({
      contentType:"text/html; charset=utf-8", body:`<style>ytcp-video-row{display:block}</style>
        <ytcp-navigation-drawer><span id="channel-name">MXS-CID</span><a href="/channel/${channel}">频道</a></ytcp-navigation-drawer>
        <ytcp-video-row><a href="/video/another0001/edit">${title}</a><div class="tablecell-visibility"><span>私享</span></div></ytcp-video-row>
        <ytcp-video-row><a href="/video/${videoId}/edit">${title}</a><div class="tablecell-visibility"><span>私享</span><span>草稿</span></div></ytcp-video-row>`,
    }));
    const recovery = reconcileYoutubeUpload(page, channel, videoId,
      {file:"",title,description:"",tags:[],privacy:"private",uploadKey:"ep1",rightsManagement:true}, async()=>{});
    const draft = page.getByText("草稿", {exact:true});
    await draft.waitFor();
    const early = await Promise.race([recovery.then(()=>true),page.waitForTimeout(600).then(()=>false)]);
    assert.equal(early,false);
    await draft.evaluate(node=>node.remove());
    assert.deepEqual(await recovery,{videoId});
  } finally { await browser.close(); }
});

test("real browser selects a file through the custom component's button", async t => {
  const executable = await resolveYoutubeBrowserExecutable().catch(()=>undefined);
  if(!executable){t.skip("No installed Chrome/Edge");return;}
  const browser = await chromium.launch({executablePath:executable.path,headless:true});
  const directory = await mkdtemp(path.join(os.tmpdir(),"youtube-picker-"));
  try {
    const file = path.join(directory,"video.mp4");
    await writeFile(file,"test fixture");
    const page = await browser.newPage();
    await page.setContent(`<ytcp-uploads-dialog><ytcp-uploads-file-picker>
      <ytcp-button id="select-files-button"><button>选择文件</button></ytcp-button>
      <input type="file" name="Filedata" multiple style="display:none">
      </ytcp-uploads-file-picker><div id="title-textarea" hidden><div contenteditable="true"></div></div>
      </ytcp-uploads-dialog><script>
      const picker=document.querySelector('ytcp-uploads-file-picker');
      const input=picker.querySelector('input');
      let clicked=false;
      picker.querySelector('button').onclick=()=>{clicked=true;input.click();};
      input.onchange=()=>{if(clicked && input.files.length)document.querySelector('#title-textarea').hidden=false;};
      </script>`);
    const messages:string[]=[];
    await selectYoutubeVideo(page,file,{assertActive:async()=>{},progress:async(_,message)=>{messages.push(message);}});
    assert.equal(await page.locator('input').evaluate(node=>(node as HTMLInputElement).files?.[0]?.name),'video.mp4');
    assert.ok(await page.locator('#title-textarea').isVisible());
    assert.ok(messages.some(message=>message.includes('video.mp4')));

    // The real overlay intercepts clicks even though the file input is attached.
    await page.setContent(`<ytcp-uploads-dialog><ytcp-uploads-file-picker>
      <ytcp-button id="select-files-button"><button>选择文件</button></ytcp-button>
      <input type="file" name="Filedata" style="display:none">
      </ytcp-uploads-file-picker><div id="title-textarea" hidden><div contenteditable="true"></div></div>
      </ytcp-uploads-dialog><div role="dialog" style="position:fixed;inset:0;background:white;z-index:999">
      <h2>大功告成</h2><p>你已经可以使用此功能。</p><button onclick="this.parentElement.remove()">知道了</button></div>
      <script>{
      const input=document.querySelector('input');
      document.querySelector('#select-files-button button').onclick=()=>input.click();
      input.onchange=()=>{document.querySelector('#title-textarea').hidden=false;};
      }</script>`);
    await selectYoutubeVideo(page,file,{assertActive:async()=>{},progress:async(_,message)=>{messages.push(message);}});
    assert.equal(await page.getByRole('dialog').count(),0);
    assert.ok(await page.locator('#title-textarea').isVisible());
    assert.ok(messages.some(message=>message.includes('已关闭功能开通成功提示')));

    await t.test("upload-only skips all form controls and waits past a rounded 100%", async () => {
      const channelId="UC"+"b".repeat(22);
      await page.route(`https://studio.youtube.com/channel/${channelId}/videos/upload?*`,route=>route.fulfill({
        contentType:"text/html; charset=utf-8",body:`
          <ytcp-uploads-dialog>
            <ytcp-uploads-file-picker>
              <ytcp-button id="select-files-button"><button>选择文件</button></ytcp-button>
              <input type="file" name="Filedata" hidden>
            </ytcp-uploads-file-picker>
            <section hidden>
              <ytcp-video-upload-progress>
                <span id="uploading-badge" aria-label="正在上传，已完成 100% ... "></span>
                <span>正在检查：4%</span>
              </ytcp-video-upload-progress>
              <button id="next-button">继续</button><button id="done-button">发布</button>
            </section>
          </ytcp-uploads-dialog>
          <script>
            const input=document.querySelector('input'), widget=document.querySelector('ytcp-video-upload-progress');
            document.querySelector('button').onclick=()=>input.click();
            input.onchange=()=>{
              document.querySelector('section').hidden=false;
              document.querySelector('ytcp-uploads-dialog').videoId="abcdefghijk";
              widget.uploadDetails={status:"PENDING"};widget.uploadingStatus="UPLOADING";
              document.querySelector('section').onclick=()=>document.title="unexpected form action";
            };
          </script>`}));
      const checkpoints:YoutubeUploadCheckpoint[]=[];
      let observedPending=false;
      const result=await uploadYoutubeInBrowser(page,{
        file,title:"must not be filled",description:"ignored",tags:["ignored"],privacy:"public",
        uploadKey:"transfer",rightsManagement:false,
      },{
        channelId,revalidateChannel:async()=>{},assertActive:async()=>{},
        checkpoint:value=>checkpoints.push(value),
        progress:async(percent,message)=>{
          if (percent===100 && message.includes("正在上传")) {
            observedPending=true;
            assert.deepEqual(checkpoints.map(item=>item.confirmed),[false]);
            await page.evaluate(()=>{
              const widget=document.querySelector("ytcp-video-upload-progress")!;
              Object.assign(widget,{uploadDetails:{status:"TRANSFER_COMPLETED"},uploadingStatus:"PROCESSING"});
              widget.querySelector("#uploading-badge")!.setAttribute("aria-label","上传完毕");
            });
          }
        },
      });
      assert.equal(observedPending,true);
      assert.equal(result.videoId,"abcdefghijk");
      assert.deepEqual(checkpoints.map(item=>item.confirmed),[false,true]);
      assert.equal(await page.title(),"");
    });
    // Replay the observed Studio workflow, including the new audience wording,
    // asynchronous step transitions and a per-video saved row instead of a share dialog.
    await page.setContent(`<button id="create">创建</button>
      <div id="upload-button"><button><div>上传视频</div></button></div>
      <button id="upload" role="menuitem" hidden><yt-formatted-string>上传视频</yt-formatted-string></button>
      <ytcp-uploads-dialog hidden><ytcp-uploads-file-picker>
        <ytcp-button id="select-files-button"><button>选择文件</button></ytcp-button>
        <input type="file" name="Filedata" style="display:none">
      </ytcp-uploads-file-picker><section id="metadata" hidden>
        <div id="title-textarea"><div contenteditable="true">一张旧票断七年情 第1集 静音版</div></div>
        <div id="description-textarea"><div contenteditable="true">频道默认说明</div></div>
        <tp-yt-paper-radio-button name="VIDEO_MADE_FOR_KIDS_NOT_MFK" role="radio">不，内容不是面向儿童的</tp-yt-paper-radio-button>
        <a id="video-url">视频链接</a>
        <ytcp-stepper id="ytcp-uploads-dialog-stepper"><button role="tab" test-id="DETAILS" aria-selected="true">详细信息</button></ytcp-stepper>
        <ytcp-video-upload-progress><span id="uploading-badge" role="img" aria-label="正在上传 42%"></span><span>检查完毕。未发现任何问题。</span></ytcp-video-upload-progress>
        <fieldset id="rights" hidden>
            <select aria-label="上传政策"><option>全球获利</option></select>
            <input type="radio" aria-label="全球" checked>
          <select aria-label="资产类型"><option>电视剧集</option><option>网络</option></select>
          <ytcms-asset-metadata-editor><ytcp-form-textarea id="metadata-title-input"><span>剧集标题（必填）</span><textarea aria-label="添加剧集标题">文件名 静音版</textarea></ytcp-form-textarea></ytcms-asset-metadata-editor>
        </fieldset>
        <ytcp-button id="next-button" style="display:block;width:400px"><button>继续</button></ytcp-button>
        <tp-yt-paper-radio-button name="PRIVATE" role="radio" hidden>私享</tp-yt-paper-radio-button>
        <button id="done-button" hidden>保存</button>
      </section></ytcp-uploads-dialog><script>{
      const dialog=document.querySelector('ytcp-uploads-dialog');const input=dialog.querySelector('input');
      let audience=false;
      document.querySelector('#title-textarea').oninput=()=>{
        if(document.querySelector('#title-textarea').innerText==='测试标题'){
          setTimeout(()=>document.querySelector('#video-url').href='https://www.youtube.com/shorts/abcdefghijk',100);
        }
      };
      document.querySelector('#create').onclick=()=>document.querySelector('#upload').hidden=false;
      document.querySelector('#upload').onclick=()=>{dialog.hidden=false;document.querySelector('#upload').hidden=true;};
      document.querySelector('#select-files-button button').onclick=()=>input.click();
      input.onchange=()=>{document.querySelector('ytcp-uploads-file-picker').hidden=true;document.querySelector('#metadata').hidden=false;};
      document.querySelector('[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]').onclick=()=>audience=true;
      let step=0;document.querySelector('#next-button button').onclick=()=>{
        if(!audience)throw new Error('audience missing');
        const rights=document.querySelector('#rights');
        if(!rights.hidden && (rights.querySelector('[aria-label="资产类型"]').value!=='网络' ||
            rights.querySelector('textarea').value!=='测试标题')) throw new Error('版权资产资料错误');
        setTimeout(()=>{document.querySelector('[role="tab"]').setAttribute('test-id',['RIGHTS_MANAGEMENT','CHECKS','REVIEW'][step++]);
          rights.hidden=step!==1;
          if(step===3){document.querySelector('[name="PRIVATE"]').hidden=false;document.querySelector('#done-button').hidden=false;
            setTimeout(()=>document.querySelector('#uploading-badge').setAttribute('aria-label','上传完毕'),1800);}
        },100);
      };
      document.querySelector('#done-button').onclick=()=>{
        if(document.querySelector('#uploading-badge').getAttribute('aria-label')!=='上传完毕')throw new Error('checks completion must not allow saving before transfer completes');
        window.savedDescription=document.querySelector('#description-textarea').innerText;
        dialog.hidden=true;const result=document.createElement('div');result.setAttribute('role','dialog');
        const shadow=result.attachShadow({mode:'open'});
        shadow.innerHTML='<h2>正在处理视频</h2><p>系统仍在处理你私享视频的标清 (SD) 画质。</p><span>测试标题</span><p>处理中，还剩 3 分钟</p><button>关闭</button>';
        shadow.querySelector('button').onclick=()=>{window.processingClosedAt=Date.now();result.hidden=true;};
        window.submittedAt=Date.now();document.body.append(result);
      };
      }</script>`);
    const checkpoints:YoutubeUploadCheckpoint[]=[];const progress:(number|undefined)[]=[];
    const uploadChannel='UC'+'a'.repeat(22);
    const fixture=(await page.content()).replace(/ytcp-uploads-dialog hidden(?:="")?/, 'ytcp-uploads-dialog');
    await page.route(`https://studio.youtube.com/channel/${uploadChannel}/videos/upload?*`,route=>route.fulfill({contentType:'text/html; charset=utf-8',body:fixture}));
    const result=await uploadYoutubeInBrowser(page,{file,title:'测试标题',description:'',tags:[],privacy:'private',uploadKey:'one',rightsManagement:true,episode:true}, {
      channelId:uploadChannel,revalidateChannel:async()=>{},assertActive:async()=>{},progress:async(percent)=>{progress.push(percent);},checkpoint:value=>checkpoints.push(value),
    });
    assert.equal(result.videoId,'abcdefghijk');
    assert.deepEqual(checkpoints.map(c=>c.confirmed),[false,true]);
    assert.ok(progress.includes(42));
    assert.equal(await page.evaluate(()=> (window as unknown as {savedDescription:string}).savedDescription),'频道默认说明');
    assert.equal(await page.getByRole('dialog').isVisible(),false);
    assert.ok(await page.evaluate(()=>{
      const state=window as unknown as {processingClosedAt:number;submittedAt:number};
      return state.processingClosedAt >= state.submittedAt && state.processingClosedAt-state.submittedAt < 9900
        && Date.now()-state.submittedAt >= 9900;
    }),"processing dialog closes promptly and task page stays open for the settle buffer");
  } finally {
    await browser.close();
    await rm(directory,{recursive:true,force:true});
  }
});
