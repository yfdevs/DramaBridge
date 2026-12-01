import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {resolveYoutubeBrowserExecutable} from "../src/browser-executable.js";
import {studioSnapshotStatus,type StudioSnapshot} from "../src/studio-verification.js";
import {browserProfileProcessPattern} from "../src/manual-chrome-login.js";

test("profile process matching follows relaunched browser PIDs without matching other profiles",()=>{
 const directory=path.resolve(os.tmpdir(),"youtube.profile [test]");
 const pattern=new RegExp(browserProfileProcessPattern(directory),"i");
 assert.ok(pattern.test(`msedge.exe --user-data-dir="${directory}" --new-window`));
 assert.ok(pattern.test(`msedge.exe --user-data-dir "${directory}"`));
 assert.equal(pattern.test(`msedge.exe --user-data-dir="${directory}-other"`),false);
 assert.equal(pattern.test("msedge.exe --new-window"),false);
});

test("explicit local browser paths are honored and invalid paths never silently fall back",async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),"youtube-local-browser-"));
 try{
  const executable=path.join(root,"msedge.exe");await writeFile(executable,"fixture");
  assert.deepEqual(await resolveYoutubeBrowserExecutable(` "${executable}" `),{path:executable,name:"Microsoft Edge",source:"configured"});
  await assert.rejects(resolveYoutubeBrowserExecutable(path.join(root,"missing.exe")),/程序不存在/);
  await assert.rejects(resolveYoutubeBrowserExecutable(root),/程序不存在/);
 }finally{await rm(root,{recursive:true,force:true});}
});

test("Studio verification accepts changed/queried/hidden navigation links but rejects other channels and sign-in pages",()=>{
 const id="UCfzdvy5TfMFxmDxyz5ohNRQ";
 const base:StudioSnapshot={url:`https://studio.youtube.com/channel/${id}`,channelName:"我的频道",accountButton:true,channelLinks:[]};
 for(const href of [`/channel/${id}/videos/upload?filter=all`,`/channel/${id}/videos`,`/channel/${id}/`,
  `https://studio.youtube.com/channel/${id}?view=dashboard`])assert.equal(studioSnapshotStatus({...base,channelLinks:[href]},id),"ready");
 assert.equal(studioSnapshotStatus({...base,channelLinks:[`/channel/UC${"b".repeat(22)}/videos`]},id),"wrong-channel");
 assert.equal(studioSnapshotStatus({...base,url:"https://accounts.google.com/signin",channelLinks:[`/channel/${id}`]},id),"login-required");
 assert.equal(studioSnapshotStatus(base,id),"loading","requested URL alone must never prove login");
 assert.equal(studioSnapshotStatus({...base,accessDenied:true},id),"access-denied","permission errors must not be reported as missing login");
 assert.equal(studioSnapshotStatus({...base,channelName:"",channelLinks:[`/channel/${id}`]},id),"loading");
 assert.equal(studioSnapshotStatus({...base,url:"https://studio.youtube.com/video/abcdefghijk/edit",channelLinks:[`/channel/${id}/videos`]},id),"ready");
});
