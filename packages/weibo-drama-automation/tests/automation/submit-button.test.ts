import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import { waitForWeiboSubmitButton } from "../../src/automation/publish-runner.js";

function fixture(enabled: () => boolean, advance=()=>{}, count=1) {
  let scrolled=false;
  const button={count:async()=>count,isEnabled:async()=>enabled(),scrollIntoViewIfNeeded:async()=>{scrolled=true;}};
  const page={locator:(selector:string)=>selector === "button:visible" ? {filter:({hasText}:{hasText:RegExp})=>{
    assert.ok(hasText.test(" 提交审核 "));
    assert.ok(!hasText.test("取消提交审核"));
    return button;
  }} : {allInnerTexts:async()=>[]},waitForTimeout:async()=>advance()} as unknown as Page;
  return {page,button,scrolled:()=>scrolled};
}

test("visible Element Plus submit button with aria-disabled=false is scrolled into view",async()=>{
  const f=fixture(()=>true);
  assert.equal(await waitForWeiboSubmitButton(f.page,{}),f.button);
  assert.equal(f.scrolled(),true);
});

test("waits for enabled submission and stops on cancellation without clicking twice",async()=>{
  let polls=0;
  const f=fixture(()=>polls>0,()=>{polls++;});
  await waitForWeiboSubmitButton(f.page,{});
  assert.equal(polls,1);
  const controller=new AbortController();controller.abort();
  await assert.rejects(waitForWeiboSubmitButton(f.page,{signal:controller.signal}),/abort/i);
  await assert.rejects(waitForWeiboSubmitButton(fixture(()=>true,()=>{},2).page,{}),/AMBIGUOUS/);
});
