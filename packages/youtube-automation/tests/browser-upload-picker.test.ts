import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {chromium} from "playwright";
import {resolveYoutubeBrowserExecutable} from "../src/browser-executable.js";
import {selectYoutubeVideo,uploadYoutubeInBrowser,type YoutubeUploadCheckpoint} from "../src/browser-upload.js";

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

    // Replay the observed Studio workflow, including the new audience wording,
    // asynchronous step transitions and a per-video saved row instead of a share dialog.
    await page.setContent(`<button id="create">创建</button><button id="upload" hidden>上传视频</button>
      <ytcp-uploads-dialog hidden><ytcp-uploads-file-picker>
        <ytcp-button id="select-files-button"><button>选择文件</button></ytcp-button>
        <input type="file" name="Filedata" style="display:none">
      </ytcp-uploads-file-picker><section id="metadata" hidden>
        <div id="title-textarea"><div contenteditable="true"></div></div>
        <div id="description-textarea"><div contenteditable="true">频道默认说明</div></div>
        <tp-yt-paper-radio-button name="VIDEO_MADE_FOR_KIDS_NOT_MFK" role="radio">不，内容不是面向儿童的</tp-yt-paper-radio-button>
        <a href="https://youtu.be/abcdefghijk">视频链接</a>
        <ytcp-video-upload-progress id="status">正在上传 42%</ytcp-video-upload-progress>
        <button id="next-button">继续</button>
        <tp-yt-paper-radio-button name="PRIVATE" role="radio" hidden>私享</tp-yt-paper-radio-button>
        <button id="done-button" hidden>保存</button>
      </section></ytcp-uploads-dialog><script>{
      const dialog=document.querySelector('ytcp-uploads-dialog');const input=dialog.querySelector('input');
      dialog.workflowStep='DETAILS';let audience=false;
      document.querySelector('#create').onclick=()=>document.querySelector('#upload').hidden=false;
      document.querySelector('#upload').onclick=()=>{dialog.hidden=false;document.querySelector('#upload').hidden=true;};
      document.querySelector('#select-files-button button').onclick=()=>input.click();
      input.onchange=()=>{document.querySelector('ytcp-uploads-file-picker').hidden=true;document.querySelector('#metadata').hidden=false;};
      document.querySelector('[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]').onclick=()=>audience=true;
      let step=0;document.querySelector('#next-button').onclick=()=>{
        if(!audience)throw new Error('audience missing');
        setTimeout(()=>{dialog.workflowStep=['ELEMENTS','CHECKS','VISIBILITY'][step++];
          if(step===3){document.querySelector('[name="PRIVATE"]').hidden=false;document.querySelector('#done-button').hidden=false;
            setTimeout(()=>document.querySelector('#status').textContent='上传完成',1800);}
        },100);
      };
      document.querySelector('#done-button').onclick=()=>{
        window.savedDescription=document.querySelector('#description-textarea').innerText;
        dialog.hidden=true;const result=document.createElement('ytcp-uploads-still-processing-dialog');
        result.videoId='abcdefghijk';result.isStillUploading=false;
        result.innerHTML='<h2>正在处理视频</h2><p>系统仍在处理你私享视频的标清 (SD) 画质。</p><button>关闭</button>';
        result.querySelector('button').onclick=()=>{window.processingClosedAt=Date.now();result.hidden=true;};
        window.submittedAt=Date.now();document.body.append(result);
      };
      }</script>`);
    const checkpoints:YoutubeUploadCheckpoint[]=[];const progress:(number|undefined)[]=[];
    const result=await uploadYoutubeInBrowser(page,{file,title:'测试标题',description:'',tags:[],privacy:'private',uploadKey:'one'}, {
      assertActive:async()=>{},progress:async(percent)=>{progress.push(percent);},checkpoint:value=>checkpoints.push(value),
    });
    assert.equal(result.videoId,'abcdefghijk');
    assert.deepEqual(checkpoints.map(c=>c.confirmed),[false,true]);
    assert.ok(progress.includes(42));
    assert.equal(await page.evaluate(()=> (window as unknown as {savedDescription:string}).savedDescription),'频道默认说明');
    assert.equal(await page.locator('ytcp-uploads-still-processing-dialog').isVisible(),false);
    assert.ok(await page.evaluate(()=>{
      const state=window as unknown as {processingClosedAt:number;submittedAt:number};
      return state.processingClosedAt-state.submittedAt>=9900;
    }),"processing dialog closes after the settle buffer without waiting for transcoding");
  } finally {
    await browser.close();
    await rm(directory,{recursive:true,force:true});
  }
});
