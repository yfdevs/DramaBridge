import assert from "node:assert/strict";
import {test} from "node:test";
import {parseYoutubeAccountSwitcher,youtubeIdentityUrl} from "../src/account-switcher.js";

const current="UC"+"a".repeat(22);
function account(name:string,handle:string,pageId:string,selected=false){return {accountItem:{accountName:{simpleText:name},channelHandle:{simpleText:handle},hasChannel:true,isSelected:selected,
 serviceEndpoint:{selectActiveIdentityEndpoint:{supportedTokens:[{pageIdToken:{pageId}},{accountSigninToken:{signinUrl:`https://www.youtube.com/signin?authuser=0&pageid=${pageId}&session_logininfo=do-not-save`}}],
 nextNavigationEndpoint:{urlEndpoint:{url:`https://studio.youtube.com/channel/${current}`}}}}}};}
test("account switcher parses identity routes without mistaking shared next URLs for channel IDs",()=>{
 const payload={code:"SUCCESS",data:{header:{email:{simpleText:"owner@example.com"}},contents:[account("频道一 ()","@one","100000000000000000001",true),account("频道二","@two","100000000000000000002")]}};
 const choices=parseYoutubeAccountSwitcher(payload,current);
 assert.equal(choices.length,2);assert.equal(choices[0]?.name,"频道一");assert.equal(choices[0]?.channelId,current);
 assert.equal(choices[1]?.channelId,undefined,"each next URL is the old channel, not the target channel");
 assert.equal(new URL(choices[1]!.identityUrl).searchParams.get("pageid"),"100000000000000000002");
 assert.ok(!choices[1]!.identityUrl.includes("session_logininfo"));assert.equal(choices[1]?.googleAccount,"owner@example.com");
});
test("identity URLs reject foreign origins and mismatched identity selectors",()=>{
 assert.throws(()=>youtubeIdentityUrl("https://evil.example/signin?authuser=0"),/身份地址/);
 assert.throws(()=>youtubeIdentityUrl("https://www.youtube.com/signin?authuser=0&pageid=100000000000000000001","100000000000000000002"),/不一致/);
 assert.throws(()=>parseYoutubeAccountSwitcher({code:"UNAUTHENTICATED"}),/登录/);
});
