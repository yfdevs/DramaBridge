import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import { test } from "node:test";
import {
  YoutubeBrowserSessions,
  studioChannelId,
  youtubeVideoEditUrl,
  type YoutubeBrowserCredential,
} from "../src/browser-session.js";
import { applyYoutubeBrowserRights } from "../src/browser-rights.js";

const channel = "UC" + "a".repeat(22);
const dashboard = `https://studio.youtube.com/channel/${channel}`;

test("three uploads share a channel with separate tabs; a fourth waits and cancellation returns its slot", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "youtube-upload-parallel-"));
  const f = fixture(directory);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const entered: unknown[] = [];
  const jobs: Promise<unknown>[] = [];
  let cancelled = false;
  try {
    await f.manager.start("default");
    f.pages[0]!.current = dashboard;
    await f.manager.save("default");
    f.credentials.set("default", { ...f.credentials.get("default")!, channelId: "", channelKey: "@test" });
    for (let index = 0; index < 3; index++) {
      jobs.push(f.manager.withUpload("default", async () => {
        if (index === 0 && cancelled) throw new Error("task cancelled");
      }, async page => {
        entered.push(page);
        if (index === 0) {
          while (!cancelled) await new Promise(resolve => setTimeout(resolve, 10));
          throw new Error("task cancelled");
        }
        await hold;
      }));
    }
    const firstResult = assert.rejects(jobs[0]!, /task cancelled/);
    await waitUntil(() => entered.length === 3);
    assert.equal(new Set(entered).size, 3);
    assert.equal(f.pages.flatMap(page => page.navigations).filter(url => url.startsWith("https://www.youtube.com/signin?")).length, 1);
    assert.equal(f.manager.status("default").busy, true);
    await assert.rejects(f.manager.forget("default"), /正在执行操作/);
    let waitingCancelled = false;
    const waiting = f.manager.withUpload("default", async () => {
      if (waitingCancelled) throw new Error("waiting cancelled");
    }, async () => { throw new Error("cancelled upload must not start"); });
    const waitingResult = assert.rejects(waiting, /waiting cancelled/);
    jobs.push(f.manager.withUpload("default", async () => {}, async page => {
      entered.push(page);
      await hold;
    }));
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(entered.length, 3);
    waitingCancelled = true;
    await waitingResult;
    cancelled = true;
    await firstResult;
    await waitUntil(() => entered.length === 4);
    release();
    await Promise.all(jobs.slice(1));
    assert.equal(f.manager.status("default").busy, false);
    assert.equal((entered[0] as {isClosed():boolean}).isClosed(), false);
    for (const page of entered.slice(1)) assert.equal((page as {isClosed():boolean}).isClosed(), true);
  } finally {
    cancelled = true;
    release();
    await Promise.allSettled(jobs);
    await f.manager.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function waitUntil(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check());
}

test("uploads in another channel of the same Google login wait without switching identities", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "youtube-upload-channels-"));
  const f = fixture(directory);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const jobs: Promise<unknown>[] = [];
  try {
    await f.manager.start("default");
    f.pages[0]!.current = dashboard;
    await f.manager.save("default");
    const second = "b".repeat(32);
    const secondChannel = "UC" + "b".repeat(22);
    f.credentials.set(second, {...f.credentials.get("default")!, channelId: secondChannel, profileId: "default"});
    let firstStarted = false, secondStarted = false;
    jobs.push(f.manager.withUpload("default", async () => {}, async () => {
      firstStarted = true;
      await hold;
    }));
    await waitUntil(() => firstStarted);
    const pagesBefore = f.pages.length;
    jobs.push(f.manager.withUpload(second, async () => {}, async (_page, selected) => {
      assert.equal(selected, secondChannel);
      secondStarted = true;
    }));
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(secondStarted, false);
    assert.equal(f.pages.length, pagesBefore);
    release();
    await Promise.all(jobs);
    assert.equal(secondStarted, true);
  } finally {
    release();
    await Promise.allSettled(jobs);
    await f.manager.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("ordinary video settings cannot be mistaken for Content ID controls or saved partially", async () => {
  let saves = 0;
  const missing = {
    or() { return this; },
    filter() { return this; },
    isVisible: async () => false,
    click: async () => { throw new Error("未找到权利管理入口"); },
  };
  const page = {
    url: () => youtubeVideoEditUrl("abcdefghijk"),
    getByText: () => missing,
    locator: () => missing,
    getByRole: (_role: string, options: { name: RegExp }) =>
      options.name.test("保存") ? { click: async () => { saves++; } } : missing,
  };
  await assert.rejects(applyYoutubeBrowserRights(page as never, async () => {}), /权利管理/);
  assert.equal(saves, 0);
  await assert.rejects(
    applyYoutubeBrowserRights(
      { url: () => "https://evil.example/video/abcdefghijk/edit" } as never,
      async () => {},
    ),
    /未进入指定视频/,
  );
});

test("browser credentials accept only platform-owned account/channel/video identifiers", () => {
  assert.equal(studioChannelId(dashboard), channel);
  assert.equal(studioChannelId(`https://evil.example/channel/${channel}`), undefined);
  assert.equal(
    youtubeVideoEditUrl("abcdefghijk"),
    "https://studio.youtube.com/video/abcdefghijk/edit",
  );
  assert.throws(() => youtubeVideoEditUrl("../accounts"));
});

function fixture(directory: string) {
  let launchFailures=0;
  const deniedChannels=new Set<string>();
  let hideChannelIds=false;
  let menuClicks=0;
  let browserExecutablePath:string|undefined;
  const manualBrowsers:(string|undefined)[]=[];
  const launchOptions:{channel?:string;executablePath?:string;headless?:boolean}[]=[];
  const savedLogins=new Map<string,YoutubeBrowserCredential>();
  let studioWindow=false;
  let finishManual!:()=>void;
  const manualClosed=new Promise<void>(resolve=>{finishManual=resolve;});
  let manualStarts=0;
  let channelMenu: {name:string;key:string;channelId:string}[] = [{name:"测试频道",key:"@test",channelId:channel}];
  let selectedChannel: string | undefined;
  const credentials = new Map<string, YoutubeBrowserCredential>();
  const launches: string[] = [];
  const pages: {
    current: string;
    closed: boolean;
    goto: (url: string) => Promise<void>;
    url: () => string;
    isClosed: () => boolean;
    navigations:string[];
  }[] = [];
  let redirect: string | undefined;
  let navigationGate: Promise<void> | undefined;
  let proxy = "";
  const switcherData = () => ({
            code:"SUCCESS",data:{googleAccountHeaderRenderer:{email:{simpleText:"owner@example.com"}},items:channelMenu.map((item,index)=>({accountItem:{
              accountName:{simpleText:item.name},channelHandle:{simpleText:item.key},hasChannel:true,
              ...(!hideChannelIds?{channelId:item.channelId}:{}),serviceEndpoint:{selectActiveIdentityEndpoint:{supportedTokens:[
                {pageIdToken:{pageId:`10000000000000000000${index}`}},{accountSigninToken:{signinUrl:`https://www.youtube.com/signin?authuser=0&pageid=10000000000000000000${index}`}}
              ]}}
            }}))}
          });
  const manager = new YoutubeBrowserSessions(() => ({
    directory,
    proxy,
    browserExecutablePath,
    all: () => Object.fromEntries(credentials),
    read: (id) => credentials.get(id),
    write: (id, value) => {
      if (value) credentials.set(id, value);
      else credentials.delete(id);
    },
    manualLogin: async (_directory,_proxy,file) => {
      manualStarts++;
      manualBrowsers.push(file);
      return {closed:manualClosed,close:async()=>{finishManual();},isStudioWindow:async()=>studioWindow,browserExecutablePath:file};
    },
    savedLogins:()=>Object.fromEntries(savedLogins),
    writeLogin:(id,value)=>{savedLogins.set(id,value);},
    launch: (async (profile: string, options: { headless: boolean; channel?: string;executablePath?:string }) => {
      if(browserExecutablePath)assert.equal(options.executablePath,browserExecutablePath);
      else assert.equal(options.channel, "chrome");
      launchOptions.push(options);
      assert.equal(typeof options.headless, "boolean");
      launches.push(profile);
      if(launchFailures-->0)throw new Error("browserType.launchPersistentContext: Target page, context or browser has been closed");
      const localPages: typeof pages = [];
      const makePage = () => {
        const page = {
          current: "about:blank",
          closed: false,
          navigations:[] as string[],
          goto: async (url: string) => {
            await navigationGate;
            page.navigations.push(url);
            const navigation=new URL(url);
            if(navigation.origin==="https://www.youtube.com"&&navigation.pathname==="/signin"){
              const index=channelMenu.findIndex((_item,index)=>navigation.searchParams.get("pageid")===`10000000000000000000${index}`);
              if(index>=0)selectedChannel=channelMenu[index]!.channelId;
              page.current=redirect??`https://studio.youtube.com/channel/${selectedChannel??channel}`;return;
            }
            page.current = redirect ?? (url === "https://studio.youtube.com" && selectedChannel ? `https://studio.youtube.com/channel/${selectedChannel}` : url);
          },
          url: () => page.current,
          isClosed: () => page.closed,
          route: async () => {},
          waitForURL: async () => {},
          bringToFront: async () => {},
          close: async () => {
            page.closed = true;
          },
          getByRole: () => ({click:async()=>{menuClicks++;}}),
          getByText: () => ({click:async()=>{menuClicks++;}}),
          waitForFunction: async () => {},
          evaluate: async (_callback:unknown,request?:{kind:string}) => request?.kind==="youtube-account-switcher"?(redirect?.includes("accounts.google.com")?{code:"LOGIN_REQUIRED"}:switcherData()):{url:page.current,channelName:"测试频道",accountButton:true,accessDenied:deniedChannels.has(selectedChannel??""),
            channelLinks:[`/channel/${studioChannelId(page.current)??selectedChannel??channel}/videos?filter=all`]},
          locator: (selector:string) => selector === "ytd-account-item-renderer" ? {
            first: () => ({waitFor:async()=>{}}),
            evaluateAll: async (read:(nodes:unknown[])=>unknown) => read(channelMenu.map(item=>({innerText:`${item.name}\n${item.key}`,data:hideChannelIds?{}:{channelId:item.channelId},querySelectorAll:()=>[],closest:()=>({textContent:"owner@example.com"})}))),
            filter: ({hasText}:{hasText:string}) => {
              const matches = channelMenu.filter(item=>item.key.includes(hasText));
              return {count:async()=>matches.length,innerText:async()=>`${matches[0]!.name}\n${matches[0]!.key}`,
                click:async()=>{menuClicks++;selectedChannel=matches[0]!.channelId;page.current=`https://studio.youtube.com/channel/${selectedChannel}`;}};
            },
          } : ({ first: () => ({ waitFor: async () => {} }) }),
        };
        pages.push(page);
        localPages.push(page);
        return page;
      };
      makePage();
      const listeners: (() => void)[] = [];
      return {
        request: {get:async()=>({url:()=>redirect??"https://studio.youtube.com/getAccountSwitcherEndpoint",ok:()=>true,text:async()=>JSON.stringify(switcherData())})},
        pages: () => localPages.filter((page) => !page.closed),
        newPage: async () => makePage(),
        on: (_event: string, callback: () => void) => listeners.push(callback),
        close: async () => {
          localPages.forEach((page) => {
            page.closed = true;
          });
          listeners.forEach((listener) => listener());
        },
        addCookies: () => {
          throw new Error("Cookie injection must never be used");
        },
      };
    }) as never,
  }));
  return {
    manager,
    credentials,
    launches,
    failLaunches:(count:number)=>{launchFailures=count;},
    denyChannel:(id:string)=>{deniedChannels.add(id);},
    allowChannel:(id:string)=>{deniedChannels.delete(id);},
    hideChannelIds:()=>{hideChannelIds=true;},
    menuClicks:()=>menuClicks,
    pages,
    setChannels: (items:typeof channelMenu) => {channelMenu=items;selectedChannel=items[0]?.channelId;},
    finishManual:()=>finishManual(),
    manualStarts:()=>manualStarts,
    manualBrowsers,launchOptions,setBrowserPath:(file:string)=>{browserExecutablePath=file;},
    savedLogins,
    setStudioWindow:(value:boolean)=>{studioWindow=value;},
    setProxy: (value: string) => {
      proxy = value;
    },
    redirect: (value?: string) => {
      redirect = value;
    },
    gate: (value?: Promise<void>) => {
      navigationGate = value;
    },
  };
}

test("collection uses a bound channel's profile and proxy without importing other accounts", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "youtube-collection-"));
  const f = fixture(directory);
  t.after(async () => {
    await f.manager.close();
    await rm(directory, { recursive: true, force: true });
  });
  const id = "b".repeat(32);
  const profileId = "f".repeat(32);
  const proxy = "http://127.0.0.1:7890";
  f.setBrowserPath(process.execPath);
  f.setProxy(proxy);
  f.credentials.set(id, {
    channelId: channel, profileId, source: "browser", savedAt: new Date().toISOString(),
    browserExecutablePath: process.execPath, connectionKey: createHash("sha256").update(proxy).digest("hex"),
  });
  const bound = await f.manager.collectionLoginTarget(id);
  assert.equal(bound.userDataDir, path.join(directory, profileId));
  assert.equal(bound.url, "https://studio.youtube.com/channel/" + channel);
  assert.deepEqual(bound.browser, { executablePath: process.execPath, proxy: { server: proxy } });
  await assert.rejects(f.manager.collectionLoginTarget(profileId), /请填写频道对应的账号 ID/);
  await assert.rejects(f.manager.collectionLoginTarget(".."), /无效/);
  const local = await f.manager.collectionLoginTarget("自建账号/1");
  assert.equal(local.userDataDir, path.join(directory, "accounts", encodeURIComponent("自建账号/1")));
  assert.equal(local.url, undefined);
  assert.deepEqual([...f.credentials.keys()], [id]);
  assert.equal(f.savedLogins.size, 0);
  assert.equal(f.launches.length, 0);
  f.setProxy("");
  await assert.rejects(f.manager.collectionLoginTarget(id), /代理设置已改变/);
});

test("a browser exiting during profile handover retries the original directory without deleting its login",async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),"youtube-browser-handover-"));const f=fixture(directory);const id="e".repeat(32);
 try{
  f.failLaunches(1);await f.manager.start(id);
  assert.equal(f.launches.length,2);assert.equal(f.launches[0],f.launches[1]);
 }finally{await f.manager.close();await rm(directory,{recursive:true,force:true});}
});

test("task channel verification uses headless Edge and promotes the same profile for visible upload",async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),"youtube-headless-preflight-"));const f=fixture(directory);
 const id="a".repeat(32),edge="C:/Edge/msedge.exe";
 try{
  f.setBrowserPath(edge);f.credentials.set(id,{channelId:channel,profileId:id,source:"browser",savedAt:new Date().toISOString(),
    browserExecutablePath:edge,connectionKey:createHash("sha256").update("").digest("hex")});
  await f.manager.check(id,async()=>{});
  assert.equal(f.launchOptions[0]?.headless,true);assert.equal(f.launchOptions[0]?.executablePath,edge);
  assert.deepEqual(f.pages.filter(page => !page.closed), [f.pages[0]]);
  await f.manager.withUpload(id,async()=>{},async(_page,selected)=>{assert.equal(selected,channel);});
  assert.deepEqual(f.launchOptions.map(options=>options.headless),[true,false]);
  assert.equal(f.launches[0],f.launches[1],"headless and visible modes must use the same persisted profile");
  assert.equal(f.pages[0]?.closed,true,"background profile owner must exit before visible upload");
  await f.manager.check(id,async()=>{});
  assert.equal(f.launches.length,2,"a visible browser already using this profile must be reused");
  assert.equal(f.pages.filter(page => !page.closed).length, 1, "preflight must not leave a visible channel tab");
 }finally{await f.manager.close();await rm(directory,{recursive:true,force:true});}
});

test("upload uses its already verified tab without reloading and preserves failed task pages",async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),"youtube-no-refresh-"));const f=fixture(directory);const id="a".repeat(32);
 try{
  f.credentials.set(id,{source:"browser",savedAt:new Date().toISOString(),profileId:id,channelId:channel,channelKey:"@test",channelName:"测试频道",
    identityUrl:"https://www.youtube.com/signin?authuser=0&pageid=100000000000000000000",connectionKey:createHash("sha256").update("").digest("hex")});
  await assert.rejects(f.manager.withUpload(id,async()=>{},async(page)=>{
    const task=f.pages.find(item=>item===page as unknown)!;
    assert.equal(task.navigations.length,1,"a fresh task tab should only navigate to its identity URL");
    assert.ok(task.navigations[0]?.startsWith("https://www.youtube.com/signin?"));
    assert.equal(f.pages.length,2,"the verified tab must be the upload tab");
    throw new Error("upload failed");
  }),/upload failed/);
  const failed=f.pages[1]!;assert.equal(failed.closed,false);
  await f.manager.withUpload(id,async()=>{},async(page)=>{assert.notEqual(page,failed);});
  assert.equal(failed.closed,false);assert.equal(failed.navigations.length,1,"retry must not navigate away the failed page");
  assert.equal(f.launches.length,1);
 }finally{await f.manager.close();await rm(directory,{recursive:true,force:true});}
});

test("manual login and automation use the same configured browser and cannot overwrite another browser's profile",async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),"youtube-browser-choice-"));const f=fixture(directory);
 const id="f".repeat(32);const chrome="C:/Chrome/chrome.exe";
 try{
  f.setBrowserPath(chrome);await f.manager.startManual(id);f.redirect(dashboard);await f.manager.confirmManual(id);
  for(let i=0;i<100&&f.manager.manualStatus(id).status!=="ready";i++)await new Promise(resolve=>setTimeout(resolve,2));
  assert.equal(f.manager.manualStatus(id).status,"ready");assert.equal(f.manualBrowsers[0],chrome);
  assert.equal(f.launchOptions[0]?.executablePath,chrome);assert.equal(f.savedLogins.get(id)?.browserExecutablePath,chrome);
  await f.manager.cancel(id);f.setBrowserPath("C:/Edge/msedge.exe");
  await assert.rejects(f.manager.startManual("e".repeat(32),undefined,id),/另一种浏览器/);
  assert.equal(f.savedLogins.get(id)?.browserExecutablePath,chrome);
 }finally{await f.manager.close();await rm(directory,{recursive:true,force:true});}
});

test("manual Chrome login precedes automation, and only verified Studio login becomes ready", async () => {
  const directory=await mkdtemp(path.join(os.tmpdir(),"youtube-manual-login-"));
  const f=fixture(directory);const id="a".repeat(32);
  try {
    assert.equal((await f.manager.startManual(id)).status,"waiting");
    assert.equal(f.manualStarts(),1);
    assert.equal(f.launches.length,0,"no automation browser may participate in manual Google sign-in");
    assert.equal(f.savedLogins.get(id)?.needsLogin,true);
    f.redirect(dashboard);await f.manager.confirmManual(id);
    for(let i=0;i<100&&f.manager.manualStatus(id).status!=="ready";i++)await new Promise(resolve=>setTimeout(resolve,2));
    assert.equal(f.manager.manualStatus(id).status,"ready");
    assert.equal(f.launches.length,1);
    assert.equal(f.credentials.size,0,"verification alone must not create channel records");
    assert.equal(f.savedLogins.get(id)?.needsLogin,false);
    assert.equal(f.savedLogins.get(id)?.channelId,channel);
  } finally {await f.manager.close();await rm(directory,{recursive:true,force:true});}
});

test("a Studio window triggers automatic confirmation without discarding the saved login profile", async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),"youtube-studio-window-"));const f=fixture(directory);const id="e".repeat(32);
  try{
    await f.manager.startManual(id);f.redirect(dashboard);f.setStudioWindow(true);
    for(let i=0;i<140&&f.manager.manualStatus(id).status!=="ready";i++)await new Promise(resolve=>setTimeout(resolve,25));
    assert.equal(f.manager.manualStatus(id).status,"ready");assert.equal(f.savedLogins.get(id)?.needsLogin,false);
    await f.manager.cancel(id);
    assert.equal(f.savedLogins.has(id),true,"cancelling channel selection must retain an authenticated login");
  }finally{await f.manager.close();await rm(directory,{recursive:true,force:true});}
});

test("closing Chrome without signing in fails verification; cancelling opens no automation browser", async () => {
  const directory=await mkdtemp(path.join(os.tmpdir(),"youtube-manual-failure-"));
  const f=fixture(directory);const id="b".repeat(32);
  try {
    await f.manager.startManual(id);f.redirect("https://accounts.google.com/v3/signin");f.finishManual();
    for(let i=0;i<100&&f.manager.manualStatus(id).status!=="failed";i++)await new Promise(resolve=>setTimeout(resolve,2));
    assert.equal(f.manager.manualStatus(id).status,"failed");
    assert.match(f.manager.manualStatus(id).error!,/尚未完成/);
    f.redirect(dashboard);await f.manager.confirmManual(id);
    for(let i=0;i<100&&f.manager.manualStatus(id).status!=="ready";i++)await new Promise(resolve=>setTimeout(resolve,2));
    assert.equal(f.manager.manualStatus(id).status,"ready","failed verification can retry against the same saved profile");
    const cancelled=fixture(directory);await cancelled.manager.startManual("c".repeat(32));
    await cancelled.manager.cancel("c".repeat(32));
    assert.equal(cancelled.launches.length,0);
    assert.throws(()=>cancelled.manager.manualStatus("c".repeat(32)),/会话已结束/);
    await cancelled.manager.close();
  } finally {await f.manager.close();await rm(directory,{recursive:true,force:true});}
});

test("one Google login imports selected channels in a batch and reuses the same profile", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "youtube-batch-channels-"));
  const f = fixture(directory);
  const loginId = "c".repeat(32), firstId = "a".repeat(32), secondId = "b".repeat(32);
  const choices = [{name:"频道一",key:"@one",channelId:"UC"+"a".repeat(22)}, {name:"频道二",key:"@two",channelId:"UC"+"b".repeat(22)}];
  try {
    f.setChannels(choices);
    await f.manager.start(loginId);
    assert.equal(f.credentials.size,0,"login itself must not create a placeholder channel account");
    assert.deepEqual((await f.manager.channels(loginId)).map(({name,key,channelId,googleAccount})=>({name,key,channelId,googleAccount})),choices.map(({name,key,channelId})=>({name,key,channelId,googleAccount:"owner@example.com"})));
    let binds=0;
    await assert.rejects(f.manager.importChannels(loginId,["@unknown"],async()=>{binds++;return firstId;}),/有效频道/);
    assert.equal(binds,0);
    const result=await f.manager.importChannels(loginId,["@one","@two","@one"],async channel=>channel.channelId===choices[0]!.channelId?firstId:secondId);
    assert.equal(result.count,2);
    assert.equal(f.credentials.get(firstId)?.profileId,loginId);
    assert.equal(f.credentials.get(secondId)?.profileId,loginId);
    assert.equal(f.credentials.get(secondId)?.channelId,choices[1]!.channelId);
    const nextLogin="d".repeat(32);
    await f.manager.start(nextLogin,firstId);
    await f.manager.importChannels(nextLogin,["@one","@two"],async channel=>channel.channelId===choices[0]!.channelId?firstId:secondId);
    assert.equal(f.credentials.size,2,"resync must update channel bindings rather than duplicate them");
    assert.equal(f.launches.length,1);
  } finally {
    await f.manager.close();
    await rm(directory,{recursive:true,force:true});
  }
});

test("channel metadata is saved without switching or validating individual channels",async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),"youtube-partial-import-"));const f=fixture(directory);
 const login="c".repeat(32),good="a".repeat(32),bad="b".repeat(32);
 const choices=[{name:"无权限频道",key:"@denied",channelId:"UC"+"b".repeat(22)},{name:"可用频道",key:"@allowed",channelId:channel}];
 try{
  f.setChannels(choices);f.denyChannel(choices[0]!.channelId);await f.manager.start(login);
  const result=await f.manager.importChannels(login,choices.map(item=>item.key),async item=>item.channelKey==="@denied"?bad:good);
  assert.equal(result.count,2);assert.deepEqual(result.failed,[]);
  assert.equal(f.credentials.get(good)?.channelId,channel);assert.equal(f.credentials.size,2);
  assert.equal(f.credentials.get(bad)?.channelKey,"@denied");assert.equal(f.launches.length,1);
 }finally{await f.manager.close();await rm(directory,{recursive:true,force:true});}
});

test("channel handles can be saved immediately and resolved safely when a task starts",async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),"youtube-deferred-channel-"));const f=fixture(directory);
 const login="c".repeat(32),id="a".repeat(32);
 try{
  f.hideChannelIds();await f.manager.start(login);
  await f.manager.importChannels(login,["@test"],async()=>id);
  assert.equal(f.credentials.get(id)?.channelId,"");assert.equal(f.manager.status(id).channelKey,"@test");
  await f.manager.check(id);
  assert.equal(f.credentials.get(id)?.channelId,channel);assert.equal(f.manager.status(id).channelKey,"@test");
  assert.equal(f.menuClicks(),0,"channel discovery and task verification must not click account menus");
 }finally{await f.manager.close();await rm(directory,{recursive:true,force:true});}
});

test("manual login requires Studio confirmation, persists and rejects migrated cookies and changed proxy", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "youtube-browser-"));
  const f = fixture(directory);
  try {
    await assert.rejects(f.manager.check("default"), /浏览器登录/);
    await f.manager.start("default");
    await assert.rejects(f.manager.save("default"), /目标频道|登录/);
    assert.equal(f.credentials.size, 0);
    f.pages[0]!.current = dashboard;
    await f.manager.save("default");
    assert.equal(f.credentials.get("default")?.source, "browser");
    await f.manager.check("default");
    await f.manager.close();
    await f.manager.check("default");
    assert.equal(f.launches[0], f.launches[1]);
    f.setProxy("http://127.0.0.1:7890");
    await assert.rejects(f.manager.check("default"), /代理设置已改变/);
    assert.equal(f.launches.length, 2);
    f.setProxy("");
    f.redirect("https://accounts.google.com/signin");
    await assert.rejects(f.manager.check("default"), /登录已失效/);
    assert.equal(f.manager.status("default").needsLogin, true);
    f.redirect(`https://studio.youtube.com/channel/UC${"z".repeat(22)}`);
    await assert.rejects(f.manager.check("default"), /未能进入已绑定频道/);
    f.credentials.set("a".repeat(32), { channelId: channel, savedAt: "old", source: "cookies" });
    assert.equal(f.manager.status("a".repeat(32)).saved, false);
    await assert.rejects(f.manager.start("a".repeat(32)), /旧 Cookie/);
    await assert.rejects(f.manager.check("../escape"), /无效/);
  } finally {
    await f.manager.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("channels reuse one Google browser and lock by profile; deleting a binding preserves other channels", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "youtube-shared-"));
  const f = fixture(directory);
  const second = "b".repeat(32),
    secondChannel = "UC" + "b".repeat(22);
  try {
    await f.manager.start("default");
    f.pages[0]!.current = dashboard;
    await f.manager.save("default");
    await f.manager.start(second, "default");
    await assert.rejects(f.manager.check("default"), /完成或取消/);
    f.pages[0]!.current = `https://studio.youtube.com/channel/${secondChannel}`;
    await f.manager.save(second);
    assert.equal(f.launches.length, 1);
    assert.equal(f.manager.status(second).profileId, "default");
    assert.equal(f.manager.status(second).channelId, secondChannel);
    let release!: () => void;
    f.gate(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const check = f.manager.check("default");
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(f.manager.status(second).busy, true);
    await assert.rejects(f.manager.start(second), /正在执行/);
    release();
    await check;
    f.gate();
    await f.manager.check(second);
    assert.ok(f.pages.some(page=>page.current===dashboard&&page.closed));
    assert.ok(f.pages.some(page=>page.current===`https://studio.youtube.com/channel/${secondChannel}`&&page.closed));
    assert.equal(f.launches.length,1,"different channel tabs must share one browser context");
    assert.deepEqual(f.pages.filter(page=>!page.closed),[f.pages[0]],"only the original login tab remains");
    await f.manager.forget("default");
    assert.equal(f.pages[0]!.closed, false);
    await f.manager.check(second);
    assert.deepEqual(f.pages.filter(page=>!page.closed),[f.pages[0]],"repeated checks never accumulate tabs");
    await f.manager.forget(second);
    assert.equal(f.pages[0]!.closed, true);
  } finally {
    await f.manager.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("proxy changes during login cannot be saved, and cancellation does not bind credentials", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "youtube-login-cancel-"));
  const f = fixture(directory);
  try {
    await f.manager.start("default");
    f.pages[0]!.current = dashboard;
    f.setProxy("http://127.0.0.1:1234");
    await assert.rejects(f.manager.save("default"), /代理设置已改变/);
    assert.equal(f.credentials.size, 0);
    await f.manager.cancel("default");
    assert.equal(f.pages[0]!.closed, true);
    assert.equal(f.credentials.size, 0);
  } finally {
    await f.manager.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("shared browser tasks queue and cancelled waiting tasks never open or edit videos", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "youtube-task-queue-"));
  const f = fixture(directory);
  try {
    await f.manager.start("default");
    f.pages[0]!.current = dashboard;
    await f.manager.save("default");
    let release!: () => void;
    let started!: () => void;
    const inEdit = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const events: string[] = [];
    const first = f.manager.withVideo(
      "default",
      "abcdefghijk",
      async () => {},
      async () => {
        events.push("first");
        started();
        await hold;
      },
    );
    await inEdit;
    const pagesBeforePreflight = f.pages.length;
    const preparation = await f.manager.check("default", async () => {});
    assert.equal(preparation.busy, true);
    assert.equal(f.pages.length, pagesBeforePreflight);
    let active = true;
    const cancelled = f.manager.withVideo(
      "default",
      "abcdefghijl",
      async () => {
        if (!active) throw new Error("task cancelled");
      },
      async () => {
        events.push("cancelled");
      },
    );
    const cancelledResult = assert.rejects(cancelled, /task cancelled/);
    const second = f.manager.withVideo(
      "default",
      "abcdefghijm",
      async () => {},
      async () => {
        events.push("second");
      },
    );
    active = false;
    assert.deepEqual(events, ["first"]);
    release();
    await Promise.all([first, second, cancelledResult]);
    assert.deepEqual(events, ["first", "second"]);
    assert.equal(
      f.pages.some((page) => page.current.includes("abcdefghijl")),
      false,
    );
  } finally {
    await f.manager.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test("legacy channel bindings resolve identity through cookies before opening any channel",async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),"youtube-direct-legacy-"));const f=fixture(directory);
 try{
  f.credentials.set("default",{source:"browser",savedAt:new Date().toISOString(),connectionKey:createHash("sha256").update("").digest("hex"),profileId:"default",channelId:"",channelKey:"@test"});
  await f.manager.withUpload("default",async()=>{},async(page)=>{
   const opened=f.pages.find(item=>item===page as unknown)!;
   assert.equal(opened.navigations.length,1);
   assert.ok(opened.navigations[0]!.startsWith("https://www.youtube.com/signin?"));
  });
  assert.ok(f.credentials.get("default")?.identityUrl);
  assert.equal(f.menuClicks(),0);
 }finally{await f.manager.close();await rm(directory,{recursive:true,force:true});}
});


test("finishing one upload retries tab cleanup without closing the other upload or login", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "youtube-tab-cleanup-"));
  const f = fixture(directory);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let pending: Promise<void> | undefined;
  try {
    await f.manager.start("default");
    f.pages[0]!.current = dashboard;
    await f.manager.save("default");
    let active = false;
    pending = f.manager.withUpload("default", async () => {}, async page => {
      active = true;
      await hold;
      assert.equal(page.isClosed(), false);
    });
    await waitUntil(() => active);
    let attempts = 0;
    const result = await f.manager.withUpload("default", async () => {}, async page => {
      const close = page.close.bind(page);
      page.close = async () => {
        if (++attempts === 1) throw new Error("transient close failure");
        await close();
      };
      return "confirmed";
    });
    assert.equal(result, "confirmed");
    assert.equal(attempts, 2);
    assert.deepEqual(f.pages.filter(page => !page.closed), [f.pages[0], f.pages[1]]);
    release();
    await pending;
    assert.deepEqual(f.pages.filter(page => !page.closed), [f.pages[0]]);
  } finally {
    release();
    await pending?.catch(() => {});
    await f.manager.close();
    await rm(directory, {recursive:true, force:true});
  }
});
