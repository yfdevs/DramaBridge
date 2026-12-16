import assert from "node:assert/strict";
import {test} from "node:test";
import {chromium} from "playwright";
import {resolveYoutubeBrowserExecutable} from "../src/browser-executable.js";
import {reconcileYoutubeUpload} from "../src/browser-upload.js";

test("saved upload recovery searches content pages and Shorts when the editor is inaccessible", async t => {
  const executable = await resolveYoutubeBrowserExecutable().catch(()=>undefined);
  if (!executable) return t.skip("No installed Chrome/Edge");
  const browser = await chromium.launch({executablePath:executable.path,headless:true});
  const channel = "UC" + "a".repeat(22), videoId = "X87P-eEKD0Q";
  const request = {file:"unused.mp4",title:"一张旧票断七年情 - 第1集 - MXS",description:"",tags:[],privacy:"private" as const,uploadKey:"original",rightsManagement:true};
  const listUrl = `https://studio.youtube.com/channel/${channel}/videos/upload`;
  try {
    for (const scenario of ["page-two", "shorts", "cancelled", "stalled"]) {
      await t.test(scenario, async () => {
        const page = await browser.newPage();
        const navigations:string[] = [], messages:string[] = [];
        page.on("request",r=>navigations.push(r.url()));
        await page.route(listUrl,route=>route.fulfill({contentType:"text/html; charset=utf-8",body:`
          <style>ytcp-video-row{display:block}</style>
          <ytcp-navigation-drawer><span id="channel-name">MXS-CID</span><a href="/channel/${channel}/videos/upload">内容</a></ytcp-navigation-drawer>
          <button role="tab" aria-selected="true" id="videos">视频</button><button role="tab" aria-selected="false" id="shorts">Shorts</button>
          <div id="rows"><ytcp-video-row><a href="/video/another0001/edit">其他视频</a><div class="tablecell-visibility"><span>私享</span></div></ytcp-video-row></div>
          <button aria-label="转到下一页" id="next" ${scenario==='shorts'?'disabled':''}>下一页</button>
          <script>
            const target='<ytcp-video-row><a href="/video/${videoId}/edit">${request.title}</a><div class="tablecell-visibility"><span>私享</span></div></ytcp-video-row>';
            document.querySelector('#next').onclick=()=>{
              window.nextClicked=true;
              ${scenario==='stalled' ? '' : "setTimeout(()=>{document.querySelector('#rows').innerHTML=target;document.querySelector('#next').disabled=true;},100);"}
            };
            document.querySelector('#shorts').onclick=()=>{
              document.querySelector('#videos').setAttribute('aria-selected','false');
              document.querySelector('#shorts').setAttribute('aria-selected','true');
              document.querySelector('#rows').innerHTML=target;
            };
          </script>`}));
        const active = async () => {
          if(scenario==='cancelled'&&await page.evaluate(()=>Boolean((window as unknown as {nextClicked?:boolean}).nextClicked)))
            throw new Error('task cancelled');
        };
        const recovery = reconcileYoutubeUpload(page,channel,videoId,request,active,async message=>{messages.push(message);});
        if(scenario==='cancelled') {
          await assert.rejects(recovery,/task cancelled/);
          assert.ok(!page.isClosed());
        } else if(scenario==='stalled') {
          await assert.rejects(recovery,/列表切换后尚未加载出新内容/);
          assert.ok(!page.isClosed());
        } else {
          assert.deepEqual(await recovery,{videoId});
          assert.ok(messages.some(message=>message.includes(scenario==='shorts'?'Shorts列表第 1 页':'视频列表第 2 页')));
        }
        assert.ok(navigations.every(url=>url===listUrl),"recovery uses the verified content list without loading or submitting an editor");
        await page.close();
      });
    }
  } finally {await browser.close();}
});
