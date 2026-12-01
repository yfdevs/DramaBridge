import assert from "node:assert/strict";
import test from "node:test";
import {youtubeAccountName} from "../src/platforms/youtube-drama/names";
test("legacy account labels remove empty parentheses while preserving meaningful suffixes",()=>{
  for(const value of ["星驰漫剧 ()","星驰漫剧（）","星驰漫剧 ( ) （）","星驰漫剧 (\u200b)"])
    assert.equal(youtubeAccountName(value),"星驰漫剧");
  assert.equal(youtubeAccountName("星驰漫剧（中文频道）"),"星驰漫剧（中文频道）");
});
