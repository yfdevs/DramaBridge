import assert from "node:assert/strict";
import test from "node:test";
import {renderToStaticMarkup} from "react-dom/server";
import React from "react";
import {Progress} from "../src/components/ui/progress";
// The standalone tsx test runner uses the classic JSX transform.
Object.assign(globalThis,{React});

test("animated progress preserves the primitive's actual percentage and custom range",()=>{
  for(const [value,max,width] of [[0,100,0],[35,100,35],[100,100,100],[50,200,25]]){
    const html=renderToStaticMarkup(<Progress value={value} max={max} aria-label="上传进度" />);
    assert.match(html,new RegExp(`aria-valuenow="${value}"`));
    assert.match(html,new RegExp(`width:${width}%`));
  }
});
test("indeterminate progress has no invented numeric ARIA value",()=>{
  const html=renderToStaticMarkup(<Progress value={null} aria-label="等待进度" />);
  assert.doesNotMatch(html,/aria-valuenow=/);
  assert.match(html,/data-indeterminate/);
});
