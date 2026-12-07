import assert from "node:assert/strict";
import {test} from "node:test";
import {chromium} from "playwright";
import {resolveYoutubeBrowserExecutable} from "../src/browser-executable.js";
import {setUploadAsset} from "../src/browser-rights.js";

test("asset dropdown nested button roles resolve to one actionable control while distinct duplicates are rejected",async t=>{
  const executable=await resolveYoutubeBrowserExecutable().catch(()=>undefined);
  if(!executable)return t.skip("No installed Chrome/Edge");
  const browser=await chromium.launch({executablePath:executable.path,headless:true});
  try {
    for(const scenario of ["nested-roles","host-without-role","duplicate-fields"]) {
      await t.test(scenario,async()=>{
        const page=await browser.newPage();
        const dropdown=`<ytcp-dropdown-trigger tabindex="0" ${scenario==='host-without-role'?'':'role="button"'}>
          <div class="container" role="button" tabindex="0"><span>资产类型</span> <span class="value">电视剧集</span></div>
        </ytcp-dropdown-trigger>`;
        await page.setContent(`<style>ytcp-uploads-dialog,ytcp-dropdown-trigger{display:block}ytcp-dropdown-trigger{width:400px}.container{width:150px}</style>
          <ytcp-uploads-dialog>${dropdown}${scenario==='duplicate-fields'?dropdown:''}
          <input aria-label="剧集标题（必填）" value="旧标题"></ytcp-uploads-dialog>
          <div role="option" hidden>网络</div>
          <script>window.opens=0;window.selections=0;
          const option=document.querySelector('[role=option]');
          for(const trigger of document.querySelectorAll('ytcp-dropdown-trigger')) {
            trigger.querySelector('.container').onclick=event=>{window.opens++;option.hidden=false;event.stopPropagation();};
          }
          option.onclick=()=>{window.selections++;document.querySelector('.value').textContent='网络';option.hidden=true;};
          </script>`);
        if(scenario==='nested-roles')assert.equal(await page.getByRole('button',{name:/^资产类型/}).count(),2,
          "reproduce the reported host and inner-container roles");
        const operation=setUploadAsset(page,page.locator('ytcp-uploads-dialog'),'原剧名 - 第1集');
        if(scenario==='duplicate-fields') {
          await assert.rejects(operation,/未显示唯一的.*资产类型/);
          assert.equal(await page.evaluate(()=>(window as unknown as {opens:number}).opens),0);
        } else {
          await operation;
          assert.equal(await page.locator('.value').innerText(),'网络');
          assert.equal(await page.getByRole('textbox').inputValue(),'原剧名 - 第1集');
          await setUploadAsset(page,page.locator('ytcp-uploads-dialog'),'原剧名 - 第1集');
          assert.deepEqual(await page.evaluate(()=>{const w=window as unknown as {opens:number;selections:number};return [w.opens,w.selections];}),[1,1]);
        }
        await page.close();
      });
    }
  } finally {await browser.close();}
});
