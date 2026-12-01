import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {openYoutubeBrowserStorage} from "../../electron/platforms/youtube-drama/browser-storage";

test("browser login metadata persists in the run directory, recovers profiles and isolates other run roots",async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),"youtube-browser-store-"));
 const id="a".repeat(32),pending="b".repeat(32);
 try{
  for(const profile of [id,pending]){
   const directory=path.join(root,"browser-profiles-v2",profile,"Default");await mkdir(directory,{recursive:true});
   await writeFile(path.join(directory,"Preferences"),"{}");
  }
  let legacyReads=0;
  const store=openYoutubeBrowserStorage(root,()=>{legacyReads++;return {
   [id]:{channelId:"UC"+"a".repeat(22),source:"browser",profileId:id,savedAt:"2026-11-27T00:00:00Z"},
   ["c".repeat(32)]:{channelId:"UC"+"c".repeat(22),source:"cookies",savedAt:"2026-11-27T00:00:00Z"},
  };});
  assert.equal(store.path,path.join(root,"data","youtube-drama-browser-credentials.json"));
  assert.deepEqual(Object.keys(store.get("accounts")),[id]);
  assert.equal(store.get("logins")[pending]?.needsLogin,true);
  store.set("accounts",{});
  const reopened=openYoutubeBrowserStorage(root,()=>{throw new Error("legacy must only migrate once");});
  assert.deepEqual(reopened.get("accounts"),{});
  assert.equal(reopened.get("logins")[id]?.channelId,"UC"+"a".repeat(22));
  assert.equal(legacyReads,1);
  const other=openYoutubeBrowserStorage(path.join(root,"other-run-root"),()=>({}));
  assert.deepEqual(other.get("accounts"),{});assert.deepEqual(other.get("logins"),{});
 }finally{await rm(root,{recursive:true,force:true});}
});
