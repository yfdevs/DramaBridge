import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import Store from "electron-store";
import type { YoutubeBrowserCredential } from "@dramabridge/youtube-automation";

export type YoutubeBrowserStorage = {accounts:Record<string,YoutubeBrowserCredential>;logins:Record<string,YoutubeBrowserCredential>;legacyImported:boolean};

export function openYoutubeBrowserStorage(runDataDir:string,legacy:()=>Record<string,YoutubeBrowserCredential>) {
  const store=new Store<YoutubeBrowserStorage>({cwd:path.join(runDataDir,"data"),name:"youtube-drama-browser-credentials",
    defaults:{accounts:{},logins:{},legacyImported:false}});
  if(!store.get("legacyImported")){
    const previous=Object.fromEntries(Object.entries(legacy()).filter(([id,value])=>value.source==="browser"&&
      /^(default|[a-f0-9]{32})$/.test(value.profileId??id)&&existsSync(path.join(runDataDir,"browser-profiles-v2",value.profileId??id))));
    store.set("accounts",{...previous,...store.get("accounts")});
    const logins={...store.get("logins")};
    for(const [id,value] of Object.entries(store.get("accounts"))){
      const profileId=value.profileId??id;
      logins[profileId]??={...value,profileId};
    }
    store.set("logins",logins);store.set("legacyImported",true);
  }
  // Recover app-owned profiles created before login metadata was persisted.
  const profiles=path.join(runDataDir,"browser-profiles-v2");
  if(existsSync(profiles)){
    const logins={...store.get("logins")};let changed=false;
    for(const entry of readdirSync(profiles,{withFileTypes:true})){
      if(!entry.isDirectory()||entry.isSymbolicLink()||!/^[a-f0-9]{32}$/.test(entry.name)||logins[entry.name])continue;
      const preferences=path.join(profiles,entry.name,"Default","Preferences");
      if(!existsSync(preferences))continue;
      logins[entry.name]={profileId:entry.name,channelId:"",source:"browser",needsLogin:true,savedAt:statSync(preferences).mtime.toISOString()};changed=true;
    }
    if(changed)store.set("logins",logins);
  }
  return store;
}
