import assert from "node:assert/strict";
import {test} from "node:test";
import {chromium} from "playwright";
import {resolveYoutubeBrowserExecutable} from "../src/browser-executable.js";
import {setUploadAsset} from "../src/browser-rights.js";

test("Content ID uses the Lit checkbox keyboard handler when its container intercepts pointer events",async t=>{
  const executable=await resolveYoutubeBrowserExecutable().catch(()=>undefined);
  if(!executable)return t.skip("No installed Chrome/Edge");
  const browser=await chromium.launch({executablePath:executable.path,headless:true});
  try {
    for(const scenario of ["keyboard","rerender","disabled","focus-trap","no-handler"]) {
      await t.test(scenario,async()=>{
        const page=await browser.newPage();
        await page.setContent(`<style>
          ytcp-uploads-dialog{display:block;height:220px;overflow:auto;width:500px}
          ytcp-checkbox-lit{display:block;margin-top:450px}
          #checkbox-container{position:relative;width:40px;height:40px;background:#ddd}
          #checkbox{position:absolute;inset:8px;pointer-events:none}
        </style><ytcp-uploads-dialog><ytcp-checkbox-lit>
          <div id="checkbox-container"><div id="checkbox" tabindex="0" role="checkbox" aria-checked="false"
            aria-disabled="${scenario==='disabled'}" aria-label="开启 Content ID 匹配"></div></div>
        </ytcp-checkbox-lit>
        <select aria-label="上传政策"><option>全球获利</option></select>
        <select aria-label="匹配政策"><option>全球屏蔽</option></select>
        <input type="radio" aria-label="全球" checked>
        <select aria-label="资产类型"><option>电视剧集</option><option>网络</option></select>
        <input aria-label="剧集标题（必填）" value="旧标题">
        </ytcp-uploads-dialog><button id="focus-trap">提示窗口</button><script>
          window.keyPresses=0;window.pointerClicks=0;window.changes=0;
          const host=document.querySelector('ytcp-checkbox-lit');
          host.addEventListener('click',()=>window.pointerClicks++);
          host.addEventListener('change',()=>window.changes++);
          if('${scenario}'==='focus-trap')host.addEventListener('focusin',()=>document.querySelector('#focus-trap').focus());
          host.addEventListener('keydown',event=>{
            if(event.code!=='Space')return;
            window.keyPresses++;event.preventDefault();event.stopPropagation();
            const box=host.querySelector('[role=checkbox]');
            if(box.getAttribute('aria-disabled')==='true'||'${scenario}'==='no-handler')return;
            if('${scenario}'==='rerender') {
              const updated=box.cloneNode(true);updated.setAttribute('aria-checked','true');box.replaceWith(updated);
            } else box.setAttribute('aria-checked','true');
            host.dispatchEvent(new Event('change',{bubbles:true}));
          });
        </script>`);
        const checkbox=page.getByRole('checkbox',{name:'开启 Content ID 匹配'});
        if(scenario==='keyboard') {
          await assert.rejects(checkbox.click({timeout:250}),/intercepts pointer events/,
            "reproduce the reported pointer interception before running the fix");
        }
        const operation=setUploadAsset(page,page.locator('ytcp-uploads-dialog'),'原剧名 - 第1集',true);
        if(scenario==='disabled') {
          await assert.rejects(operation,/当前无法修改/);
          assert.equal(await page.evaluate(()=>(window as unknown as {keyPresses:number}).keyPresses),0);
        } else if(scenario==='focus-trap') {
          await assert.rejects(operation,/未能取得键盘焦点/);
          assert.equal(await page.evaluate(()=>(window as unknown as {keyPresses:number}).keyPresses),0);
        } else if(scenario==='no-handler') {
          await assert.rejects(operation,/Timeout/);
          assert.equal(await checkbox.isChecked(),false,"no manual checked/ARIA writes can manufacture success");
        } else {
          await operation;
          assert.equal(await checkbox.isChecked(),true);
          assert.equal(await page.getByRole('combobox',{name:'资产类型'}).inputValue(),'网络');
          assert.equal(await page.getByRole('textbox').inputValue(),'原剧名 - 第1集');
          await setUploadAsset(page,page.locator('ytcp-uploads-dialog'),'原剧名 - 第1集',true);
          const state=await page.evaluate(()=>{const w=window as unknown as {keyPresses:number;changes:number;pointerClicks:number};
            return {keys:w.keyPresses,changes:w.changes,clicks:w.pointerClicks};});
          assert.deepEqual(state,{keys:1,changes:1,clicks:0},"repeated workflow checks do not toggle or click the checkbox again");
        }
        await page.close();
      });
    }
  } finally {await browser.close();}
});
