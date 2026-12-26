import path from "node:path";
import { closeCompletedPage } from "./browser-page.js";
import { mkdir, lstat, realpath, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { BrowserContext, Page } from "playwright";
import { launchPlatformBrowserContext } from "@dramabridge/browser-window";
import { openManualChromeLogin, type ManualChromeLogin } from "./manual-chrome-login.js";
import {resolveYoutubeBrowserExecutable,youtubeBrowserFamily} from "./browser-executable.js";
import {verifyYoutubeStudioChannel,YoutubeChannelAccessError} from "./studio-verification.js";
import {parseYoutubeAccountSwitcher,youtubeIdentityUrl,type YoutubeChannelChoice} from "./account-switcher.js";

export type YoutubeBrowserCredential = {
  channelId: string;
  channelName?: string;
  savedAt: string;
  checkedAt?: string;
  needsLogin?: boolean;
  source?: "browser" | "cookies";
  profileId?: string;
  connectionKey?: string;
  browserExecutablePath?:string;
  channelKey?:string;
  googleAccount?:string;
  identityUrl?:string;
};
export type YoutubeBrowserStatus = {
  channelKey?:string;
  googleAccount?:string;
  saved: boolean;
  busy: boolean;
  channelId?: string;
  channelName?: string;
  savedAt?: string;
  checkedAt?: string;
  needsLogin?: boolean;
  source?: "browser" | "cookies";
  profileId?: string;
};
export type YoutubeBrowserOptions = {
  directory: string;
  proxy: string;
  browserExecutablePath?:string;
  read: (accountId: string) => YoutubeBrowserCredential | undefined;
  write: (accountId: string, value: YoutubeBrowserCredential | undefined) => void;
  all: () => Record<string, YoutubeBrowserCredential>;
  beforeLaunch?: () => void;
  onCleanupWarning?: (message: string) => void;
  launch?: typeof launchPlatformBrowserContext;
  manualLogin?: typeof openManualChromeLogin;
  savedLogins?: () => Record<string,YoutubeBrowserCredential>;
  writeLogin?: (profileId:string,value:YoutubeBrowserCredential) => void;
};
type BrowserEntry = { context: BrowserContext; page: Page; busy: boolean; connectionKey: string;headless:boolean };
type ManualLoginState = {
  status:"waiting"|"verifying"|"ready"|"failed";error?:string;handle:ManualChromeLogin;
  cancelled:boolean;finished?:Promise<void>;profileId:string;connectionKey:string;
  timer?:ReturnType<typeof setInterval>;probeBusy?:boolean;
};

async function verifyStudioChannel(page: Page, channelId: string) {
  await verifyYoutubeStudioChannel(page,channelId);
}

async function waitForStudioLogin(page: Page) {
  await page.waitForURL(
    (url) =>
      Boolean(studioChannelId(url.href)) ||
      url.hostname === "accounts.google.com" ||
      url.hostname === "consent.google.com" ||
      url.hostname === "www.youtube.com",
    { timeout: 30_000 },
  );
}

export function youtubeAccountId(value: string) {
  if (!/^(?:default|[a-f0-9]{32})$/.test(value)) throw new Error("无效的 YouTube 账号");
  return value;
}
export function youtubeVideoEditUrl(videoId: string) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error("无效的 YouTube 视频编号");
  return `https://studio.youtube.com/video/${videoId}/edit`;
}
export function studioChannelId(url: string) {
  const parsed = new URL(url);
  return parsed.origin === "https://studio.youtube.com"
    ? /^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/|$)/.exec(parsed.pathname)?.[1]
    : undefined;
}

/** Full Chromium profiles retain HttpOnly cookies, browser storage and cookie rotations. */
export class YoutubeBrowserSessions {
  private entries = new Map<string, BrowserEntry>();
  private channelPages = new Map<string,Map<string,Page>>();
  private opening = new Set<string>();
  private operations = new Set<string>();
  private uploads = new Map<string, { channelId: string; count: number }>();
  private pending = new Map<string, string>();
  private manual = new Map<string,ManualLoginState>();

  private profile(accountId: string) {
    youtubeAccountId(accountId);
    return youtubeAccountId(
      this.pending.get(accountId) ?? this.options().read(accountId)?.profileId ?? accountId,
    );
  }

  private connectionKey() {
    return createHash("sha256").update(this.options().proxy.trim()).digest("hex");
  }

  private assertProfileBrowser(profileId:string,browser:string) {
    const options=this.options();
    const saved=options.savedLogins?.()[profileId]??Object.entries(options.all()).find(([id,value])=>(value.profileId??id)===profileId)?.[1];
    if(saved&&youtubeBrowserFamily(saved.browserExecutablePath??"chrome")!==youtubeBrowserFamily(browser))
      throw new Error("此登录记录使用另一种浏览器，请切回原浏览器，或新建 Google 登录以保留原资料");
  }

  private credential(accountId: string) {
    const binding = this.options().read(youtubeAccountId(accountId));
    const login=binding&&this.options().savedLogins?.()[binding.profileId??accountId];
    const value=binding?{...login,...binding,connectionKey:login?.connectionKey??binding.connectionKey}:undefined;
    if (!value || value.source !== "browser")
      throw new Error("请先在账号管理完成浏览器登录并确认保存");
    if (value.connectionKey !== this.connectionKey())
      throw new Error("代理设置已改变，请恢复登录时的代理后继续，避免切换登录网络");
    return value;
  }

  private async exclusive<T>(accountId: string, operation: () => Promise<T>, allowUploads = false) {
    const profileId = this.profile(accountId);
    if (this.operations.has(profileId) || this.opening.has(profileId) || (!allowUploads && this.uploads.has(profileId)))
      throw new Error("同一 Google 登录正在执行操作，请等待完成后重试");
    this.operations.add(profileId);
    try {
      return await operation();
    } finally {
      this.operations.delete(profileId);
    }
  }
  private async taskOperation<T>(
    accountId: string,
    assertActive: () => Promise<void>,
    operation: () => Promise<T>,
    uploadChannel?: () => string | undefined,
  ) {
    const profileId = this.profile(accountId);
    while (true) {
      await assertActive();
      if (this.profile(accountId) !== profileId)
        throw new Error("任务使用的浏览器登录已改变，请重新检查账号");
      const active = this.uploads.get(profileId);
      const channelId = uploadChannel?.();
      // Switching Google identities while another channel uploads would change
      // shared cookies. Only the same verified channel can share this profile.
      const compatible = !active || (channelId === active.channelId && active.count < 3);
      if (compatible && !this.operations.has(profileId) && !this.opening.has(profileId))
        return this.exclusive(accountId, operation, Boolean(channelId));
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  constructor(private readonly options: () => YoutubeBrowserOptions) {}

  /** Resolve a login without importing channels or changing the instance account list. */
  async collectionLoginTarget(accountId: string, purpose: "open" | "status" = "open") {
    if (!accountId.trim() || accountId === "." || accountId === "..") throw new Error("无效的 YouTube 账号");
    const options = this.options();
    const instanceId = /^(?:default|[a-f0-9]{32})$/.test(accountId);
    const bound = instanceId && options.read(accountId) ? this.credential(accountId) : undefined;
    const profileId = bound?.profileId ?? accountId;
    if (instanceId) {
      youtubeAccountId(profileId);
      if (purpose === "open" && (this.status(accountId).busy || [...this.pending.values()].includes(profileId))) {
        throw new Error("该 Google 登录正在使用中，请完成当前操作后重试");
      }
      if (!bound && Object.entries(options.all()).some(([id, entry]) => id !== accountId && entry.profileId === profileId)) {
        throw new Error("请填写频道对应的账号 ID，不能用其他账号的登录目录名称");
      }
    }
    // Status checks only inspect the current profile. Do not look up Chrome
    // in the registry, or attempt a new launch, for every row on every poll.
    const executablePath = purpose === "open"
      ? (await resolveYoutubeBrowserExecutable(options.browserExecutablePath)).path : undefined;
    if (instanceId && executablePath) this.assertProfileBrowser(profileId, executablePath);
    return {
      userDataDir: instanceId
        ? path.join(options.directory, profileId)
        : path.join(options.directory, "accounts", encodeURIComponent(accountId)),
      browser: { executablePath, ...(options.proxy ? { proxy: { server: options.proxy } } : {}) },
      url: bound?.channelId ? `https://studio.youtube.com/channel/${encodeURIComponent(bound.channelId)}` : undefined,
    };
  }

  status(accountId: string): YoutubeBrowserStatus {
    youtubeAccountId(accountId);
    const credential = this.options().read(accountId);
    const profileId = this.profile(accountId);
    const entry = this.entries.get(profileId);
    return {
      channelKey:credential?.channelKey,
      googleAccount:this.options().savedLogins?.()[profileId]?.googleAccount??credential?.googleAccount,
      channelId: credential?.channelId,
      channelName: credential?.channelName,
      savedAt: credential?.savedAt,
      checkedAt: credential?.checkedAt,
      source: credential?.source,
      saved: credential?.source === "browser",
      busy: this.opening.has(profileId) || this.operations.has(profileId) || this.uploads.has(profileId) || (entry?.busy ?? false),
      needsLogin: credential?.source !== "browser" || credential?.needsLogin,
      profileId,
    };
  }

  private async open(accountId: string,headless=false) {
    accountId = this.profile(accountId);
    if (this.opening.has(accountId)) throw new Error("该账号的浏览器正在启动");
    let existing = this.entries.get(accountId);
    // A persistent profile has one owner. Promote a background verifier by
    // closing it before opening the same profile in the visible browser.
    if(existing?.headless&&!headless){
      if(existing.busy)throw new Error("该账号的浏览器正在执行任务，请稍后再试");
      await existing.context.close();existing=undefined;
    }
    if (existing) {
      if (existing.connectionKey !== this.connectionKey())
        throw new Error("代理设置已改变，请恢复登录时的代理后继续");
      if (existing.page.isClosed()) existing.page = await existing.context.newPage();
      if (existing.busy) throw new Error("该账号的浏览器正在执行任务，请稍后再试");
      return existing;
    }
    this.opening.add(accountId);
    try {
      const options = this.options();
      const connectionKey = this.connectionKey();
      const directory = path.join(options.directory, accountId);
      await mkdir(directory, { recursive: true });
      options.beforeLaunch?.();
      const browser=options.launch?options.browserExecutablePath:(await resolveYoutubeBrowserExecutable(options.browserExecutablePath)).path;
      if(browser)this.assertProfileBrowser(accountId,browser);
      const launchOptions = {
        // Keep one installed Chrome profile for both manual login and automation.
        ...(browser?{executablePath:browser}:{channel:"chrome" as const}),
        headless,
        ...(options.proxy ? { proxy: { server: options.proxy } } : {}),
      };
      let context:BrowserContext|undefined;
      for(let attempt=0;attempt<3;attempt++){
        try{context=await (options.launch ?? launchPlatformBrowserContext)(directory,launchOptions);break;}
        catch(error){
          const message=(error as Error).message;
          if(!/Target page, context or browser has been closed|ProcessSingleton|profile.*(?:in use|locked)/i.test(message))throw error;
          if(attempt===2)throw new Error("浏览器未能启动，请关闭本次 YouTube 专用浏览器窗口后重试；原登录资料已保留",{cause:error});
          await new Promise<void>(resolve=>setTimeout(resolve,1500));
        }
      }
      if(!context)throw new Error("浏览器未能启动，原登录资料已保留");
      const page = context.pages()[0] ?? (await context.newPage());
      const entry = { context, page, busy: false, connectionKey,headless };
      this.entries.set(accountId, entry);
      context.on("close", () => {
        if (this.entries.get(accountId) === entry) {this.entries.delete(accountId);this.channelPages.delete(accountId);}
      });
      return entry;
    } finally {
      this.opening.delete(accountId);
    }
  }

  async start(accountId: string, reuseAccountId?: string) {
    youtubeAccountId(accountId);
    const existing = this.options().read(accountId);
    if (existing && existing.source !== "browser")
      throw new Error("旧 Cookie 授权已停用，请先清除旧授权，再用浏览器登录");
    if (existing) this.credential(accountId);
    const profileId = reuseAccountId
      ? this.profile(youtubeAccountId(reuseAccountId))
      : this.profile(accountId);
    if (reuseAccountId) this.credential(reuseAccountId);
    if (existing && (existing.profileId ?? accountId) !== profileId)
      throw new Error("已绑定登录不能直接替换，请先清除网页授权");
    if ([...this.pending].some(([id, profile]) => id !== accountId && profile === profileId))
      throw new Error("该 Google 登录正在为其他频道确认登录，请先完成或取消");
    this.pending.set(accountId, profileId);
    try {
      return await this.exclusive(accountId, async () => {
        const entry = await this.open(accountId);
        await entry.page.goto(
          existing
            ? `https://studio.youtube.com/channel/${existing.channelId}`
            : "https://www.youtube.com/channel_switcher",
          { waitUntil: "domcontentloaded", timeout: 60_000 },
        );
        await entry.page.bringToFront();
        return this.status(accountId);
      });
    } catch (error) {
      this.pending.delete(accountId);
      throw error;
    }
  }

  async startManual(loginId: string, reuseAccountId?: string, savedProfileId?: string) {
    youtubeAccountId(loginId);
    const profileId = reuseAccountId ? this.profile(youtubeAccountId(reuseAccountId)) : savedProfileId ? youtubeAccountId(savedProfileId) : loginId;
    if (reuseAccountId) this.credential(reuseAccountId);
    if ([...this.pending.values()].includes(profileId)) throw new Error("请先完成或取消该 Google 登录");
    this.pending.set(loginId,profileId);
    try {
      await this.exclusive(loginId,async()=>{
        const existing = this.entries.get(profileId);
        if (existing?.busy) throw new Error("该 Google 登录正在执行任务，请稍后登录");
        if (existing) await existing.context.close();
        const options = this.options();
        const connectionKey = this.connectionKey();
        const browser=options.manualLogin?options.browserExecutablePath:(await resolveYoutubeBrowserExecutable(options.browserExecutablePath)).path;
        if(browser)this.assertProfileBrowser(profileId,browser);
        const handle = await (options.manualLogin ?? openManualChromeLogin)(path.join(options.directory,profileId),options.proxy,browser);
        const saved=options.savedLogins?.()[profileId];
        options.writeLogin?.(profileId,{...saved,profileId,channelId:saved?.channelId??"",source:"browser",connectionKey,browserExecutablePath:handle.browserExecutablePath??browser,
          savedAt:saved?.savedAt??new Date().toISOString(),needsLogin:true});
        const state:ManualLoginState = {status:"waiting",handle,cancelled:false,profileId,connectionKey};
        this.manual.set(loginId,state);
        state.finished = handle.closed.then(async()=>{
          await new Promise<void>(resolve=>setTimeout(resolve,0));
          await this.verifyManual(loginId,state);
        }).catch((error:Error)=>{state.status="failed";state.error=error.message;});
        if (handle.isStudioWindow) state.timer=setInterval(async()=>{
          if(state.status!=="waiting"||state.probeBusy||state.cancelled)return;
          state.probeBusy=true;
          try {if(await handle.isStudioWindow!())await this.confirmManual(loginId);}
          catch(error){state.error=(error as Error).message;}
          finally{state.probeBusy=false;}
        },2000);
      });
      return this.manualStatus(loginId);
    } catch(error) { this.pending.delete(loginId); throw error; }
  }

  private async verifyManual(loginId:string,state:ManualLoginState) {
    if(state.cancelled)return;
    state.status="verifying";state.error=undefined;
    try {
      await this.exclusive(loginId,async()=>{
        if(state.cancelled)return;
        if(state.connectionKey!==this.connectionKey())throw new Error("代理设置已改变，请重新登录");
        const entry=await this.open(loginId);
        if(state.cancelled){await entry.context.close();return;}
        const channels=await this.channelChoices(entry);
        if(!channels.length)throw new Error("尚未读取到 YouTube 频道，请完成 Google 登录后重试");
        const channelId=channels[0]?.channelId??"";
        if(!state.cancelled){
          this.options().writeLogin?.(state.profileId,{channelId,profileId:state.profileId,source:"browser",
            googleAccount:channels.find(item=>item.googleAccount)?.googleAccount,
            connectionKey:state.connectionKey,browserExecutablePath:state.handle.browserExecutablePath??this.options().browserExecutablePath,savedAt:new Date().toISOString(),needsLogin:false});
          state.status="ready";
        }
      });
    }catch(error){
      state.status="failed";state.error=(error as Error).message;
      if(state.error.includes("无权访问")){
        const entry=this.entries.get(state.profileId);
        await entry?.page.goto("https://www.youtube.com/channel_switcher?next=https%3A%2F%2Fstudio.youtube.com%2F",{waitUntil:"domcontentloaded",timeout:60000}).catch(()=>{});
        await entry?.page.bringToFront().catch(()=>{});
      }else await this.entries.get(state.profileId)?.context.close().catch(()=>{});
    }finally{clearInterval(state.timer);}
  }

  async confirmManual(loginId:string) {
    const state=this.manual.get(youtubeAccountId(loginId));
    if(!state)throw new Error("登录会话已结束，请重新打开 Google 登录");
    if(state.status==="waiting"){
      state.status="verifying";
      try{await state.handle.close();}catch(error){state.status="waiting";throw error;}
    }
    else if(state.status==="failed")state.finished=this.verifyManual(loginId,state);
    return this.manualStatus(loginId);
  }

  manualStatus(loginId:string) {
    const state=this.manual.get(youtubeAccountId(loginId));
    if (!state) throw new Error("登录会话已结束，请重新登录 Google");
    return {status:state.status,...(state.error?{error:state.error}:{})};
  }

  private async stopManual(loginId:string) {
    const state=this.manual.get(loginId);
    if (!state) return;
    state.cancelled=true;
    clearInterval(state.timer);
    await state.handle.close();
    await this.entries.get(this.profile(loginId))?.context.close().catch(()=>{});
    await state.finished;
    this.manual.delete(loginId);
  }

  private async channelChoices(entry: BrowserEntry) {
    // The context request shares its cookie jar without opening a default-channel
    // page. Old bindings can acquire identity selectors before any visible navigation.
    const probe=await entry.context.newPage();
    let body:unknown;
    try{
      const origin="https://studio.youtube.com/__dramabridge_channel_probe__";
      await probe.route(origin,route=>route.fulfill({status:200,contentType:"text/html",body:"<!doctype html><title></title>"}));
      await probe.goto(origin,{waitUntil:"domcontentloaded",timeout:30000});
      const result=await probe.evaluate(async(_request:{kind:string})=>{
        const response=await fetch("/getAccountSwitcherEndpoint",{credentials:"include"});
        if(!response.ok)throw new Error("频道列表请求失败，请重新确认 Google 登录");
        return response.text();
      },{kind:"youtube-account-switcher"});
      body=typeof result==="string"?JSON.parse(result.replace(/^\)\]\}'\s*/,"")):result;
    }catch{throw new Error("频道列表读取失败，请在浏览器中完成 Google 登录后重试");}
    finally { await closeCompletedPage(probe, this.options().onCleanupWarning); }
    if((body as {code?:string})?.code!=="SUCCESS")throw new Error("尚未完成 Google 登录，请在浏览器中完成验证后再确认");
    const choices=parseYoutubeAccountSwitcher(body);
    const profileId=[...this.entries].find(([,value])=>value.context===entry.context)?.[0];
    for(const [id,binding] of Object.entries(this.options().all())){
      if((binding.profileId??id)!==profileId)continue;
      const choice=choices.find(item=>item.key===binding.channelKey);
      if(choice)this.options().write(id,{...binding,identityUrl:choice.identityUrl,googleAccount:choice.googleAccount??binding.googleAccount});
    }
    return choices;
  }

  async channels(accountId: string) {
    return this.exclusive(accountId, async () => this.channelChoices(await this.open(accountId)));
  }

  private async selectChannel(entry: BrowserEntry, channelKey: string) {
    const choice=(await this.channelChoices(entry)).find(item=>item.key===channelKey);
    if(!choice)throw new Error("频道列表已变化，请重新同步频道");
    return this.openChannelIdentity(entry,choice);
  }

  private async openChannelIdentity(entry:BrowserEntry,choice:YoutubeChannelChoice){
    const url=youtubeIdentityUrl(choice.identityUrl);
    const fresh=entry.page.url()==="about:blank";
    if(!fresh&&new URL(entry.page.url()).origin!=="https://studio.youtube.com")
      await entry.page.goto("https://studio.youtube.com",{waitUntil:"domcontentloaded",timeout:60000});
    // Match Studio's normal account-switch navigation. Its sticky per-tab
    // identity otherwise sends the new URL back to the previous channel.
    if(!fresh)await entry.page.evaluate(()=>{
      sessionStorage.removeItem("stickiness_reload");sessionStorage.removeItem("session_logininfo");sessionStorage.setItem("from_switch_account","1");
      const config=(window as unknown as {ytcfg?:{set?:(key:string,value:string)=>void}}).ytcfg;config?.set?.("LOGIN_INFO","");
      const frame=document.querySelector<HTMLIFrameElement>("#persist_identity");
      if(frame?.contentWindow&&frame.src){const origin=new URL(frame.src).origin;if(origin==="https://www.youtube.com")frame.contentWindow.postMessage({action:"clear"},origin);}
    });
    await entry.page.goto(url,{waitUntil:"domcontentloaded",timeout:60000,referer:"https://studio.youtube.com/"});
    await waitForStudioLogin(entry.page);
    await this.waitForSelectedChannel(entry.page,choice.name);
    const channelId = studioChannelId(entry.page.url());
    if (!channelId) throw new Error("未能确认所选频道，请重新登录后读取频道");
    await verifyStudioChannel(entry.page, channelId);
    return {name:choice.name,channelId,identityUrl:url};
  }

  private async waitForSelectedChannel(page:Page,name:string){
    try{
      await page.waitForFunction(name=>!!document.querySelector('#selectaccount-link')||
        /你无权查看此页面|You don.t have permission to (?:view|access) this page/i.test(document.body.innerText)||
        document.querySelector('ytcp-navigation-drawer #entity-name')?.textContent?.trim()===name,name,{timeout:30000});
    }catch{throw new Error(`频道“${name}”切换未完成，请检查浏览器中的提示后重试`);}
    const state=await page.evaluate(()=>({accessDenied:!!document.querySelector('#selectaccount-link')||
      /你无权查看此页面|You don.t have permission to (?:view|access) this page/i.test(document.body.innerText)}));
    if(state.accessDenied)throw new YoutubeChannelAccessError("当前 Google 账号无权访问此频道");
  }

  async importChannels(loginId: string, keys: string[], bind: (channel: {name:string;channelId:string;channelKey:string;profileId:string}) => Promise<string>) {
    return this.exclusive(loginId, async () => {
      const profileId = this.pending.get(loginId);
      if (!profileId) throw new Error("登录会话已结束，请重新打开登录浏览器");
      const entry = await this.open(loginId);
      const available = await this.channelChoices(entry);
      const unique = [...new Set(keys)];
      if (!unique.length || unique.some(key => !available.some(channel => channel.key === key))) throw new Error("请选择当前登录下的有效频道");
      const imported: string[] = [];
      const failed:{key:string;name:string;message:string}[]=[];
      for (let index = 0; index < unique.length; index++) {
        if (entry.connectionKey !== this.connectionKey()) throw new Error("代理设置已改变，请重新登录");
        const choice=available.find(item=>item.key===unique[index])!;
        const previous=Object.entries(this.options().all()).find(([id,value])=>(value.profileId??id)===profileId&&value.channelKey===choice.key)?.[1];
        const channel={name:choice.name.replace(/(?:\s*[(（]\s*[)）])+\s*$/u,"").trim(),channelId:choice.channelId??previous?.channelId??"",channelKey:choice.key};
        const id = youtubeAccountId(await bind({...channel,profileId}));
        const now = new Date().toISOString();
        this.options().write(id, {channelId:channel.channelId,channelKey:channel.channelKey,channelName:channel.name,profileId,
          googleAccount:choice.googleAccount,identityUrl:choice.identityUrl,connectionKey:entry.connectionKey,source:"browser",savedAt:now,needsLogin:false});
        if(choice.googleAccount){const saved=this.options().savedLogins?.()[profileId];if(saved)this.options().writeLogin?.(profileId,{...saved,googleAccount:choice.googleAccount});}
        imported.push(id);
      }
      if(!failed.length){this.pending.delete(loginId);this.manual.delete(loginId);}
      return {count:imported.length,accountIds:imported,failed};
    });
  }

  async save(accountId: string, channelKey?: string) {
    return this.exclusive(accountId, async () => {
      const profileId = this.pending.get(accountId);
      if (!profileId) throw new Error("请先打开登录浏览器");
      const entry = this.entries.get(profileId);
      if (!entry) throw new Error("登录浏览器已关闭，请重新打开");
      let selectedChannelName: string | undefined;
      if (channelKey) {
        selectedChannelName = (await this.selectChannel(entry, channelKey)).name;
      }
      if (entry.connectionKey !== this.connectionKey())
        throw new Error("代理设置已改变，请恢复打开登录浏览器时的代理后再保存");
      const studioPages = entry.context
        .pages()
        .filter((page) => Boolean(studioChannelId(page.url())));
      if (studioPages.length !== 1)
        throw new Error("请只保留一个目标频道的 Studio 页面，再确认保存");
      entry.page = studioPages[0]!;
      const channelId = studioChannelId(entry.page.url());
      if (!channelId)
        throw new Error("请在打开的浏览器完成登录、选择频道并进入 YouTube Studio 后，再确认保存");
      const previous = this.options().read(accountId);
      if (previous && previous.channelId !== channelId)
        throw new Error("当前频道与已绑定频道不同，请切换回原频道");
      await verifyStudioChannel(entry.page, channelId);
      if (entry.connectionKey !== this.connectionKey())
        throw new Error("代理设置已改变，请恢复打开登录浏览器时的代理后再保存");
      const now = new Date().toISOString();
      this.options().write(accountId, {
        channelId,
        ...(selectedChannelName || previous?.channelName ? {channelName:selectedChannelName || previous?.channelName} : {}),
        profileId,
        connectionKey: entry.connectionKey,
        source: "browser",
        savedAt: previous?.savedAt ?? now,
        checkedAt: now,
        needsLogin: false,
      });
      this.pending.delete(accountId);
      return this.status(accountId);
    });
  }

  async cancel(accountId: string) {
    await this.stopManual(accountId);
    return this.exclusive(accountId, async () => {
      if(!this.options().read(youtubeAccountId(accountId)))await this.entries.get(this.profile(accountId))?.context.close();
      this.pending.delete(accountId);
    });
  }

  async check(accountId: string, assertActive?: () => Promise<void>) {
    if (assertActive) {
      await assertActive();
      const credential = this.credential(accountId);
      const status = this.status(accountId);
      // Another task can prepare media while this login is in use. withUpload
      // always verifies the live channel again before it accepts a file.
      if (status.busy && !credential.needsLogin && ![...this.pending.values()].includes(this.profile(accountId))) return status;
    }
    return this.exclusive(accountId, async () => {
      const status = await this.checkSession(accountId, assertActive ?? (async () => {}), !!assertActive);
      // A standalone check has no upload to hand the verified tab to.
      await closeCompletedPage(this.takeChannelPage(accountId), this.options().onCleanupWarning);
      return status;
    });
  }

  private async checkSession(accountId: string, assertActive: () => Promise<void>,background=false, reuseIdentity=false) {
    let credential = this.credential(accountId);
    if ([...this.pending.values()].includes(this.profile(accountId)))
      throw new Error("请先完成或取消浏览器登录确认");
    const entry = await this.open(accountId,background);
    const profileId=this.profile(accountId);
    let tabs=this.channelPages.get(profileId);
    if(!tabs){tabs=new Map();this.channelPages.set(profileId,tabs);}
    let page=tabs.get(accountId);
    if(!page||page.isClosed()){page=await entry.context.newPage();tabs.set(accountId,page);}
    const channelEntry={...entry,page};
    entry.busy = true;
    try {
      await assertActive();
      let identityVerified=false;
      if(!reuseIdentity && (credential.identityUrl||credential.channelKey)){
        const selected=credential.identityUrl&&credential.channelName?
          await this.openChannelIdentity(channelEntry,{name:credential.channelName,key:credential.channelKey??credential.channelId,identityUrl:credential.identityUrl}):
          await this.selectChannel(channelEntry,credential.channelKey!);
        if(credential.channelId&&credential.channelId!==selected.channelId)throw new Error("频道标识已变化，请重新同步频道后添加任务");
        credential={...credential,channelId:selected.channelId,identityUrl:selected.identityUrl};
        this.options().write(accountId,credential);
        identityVerified=true;
      }
      // Studio's root follows the Google account's last-selected channel, which
      // may differ from the channel this task is bound to.
      if(!identityVerified){
        await page.goto(`https://studio.youtube.com/channel/${credential.channelId}`, {
          waitUntil: "domcontentloaded",
          timeout: 60_000,
        });
        await waitForStudioLogin(page);
      }
      const channelId = studioChannelId(page.url());
      if (!channelId) {
        this.options().write(accountId, { ...credential, needsLogin: true });
        throw new Error("浏览器登录已失效，请打开登录浏览器，手动完成 Google 验证后确认保存");
      }
      if (channelId !== credential.channelId)
        throw new Error("未能进入已绑定频道，请确认当前 Google 账号有该频道的管理权限");
      await verifyStudioChannel(page, channelId);
      await assertActive();
      this.options().write(accountId, {
        ...credential,
        checkedAt: new Date().toISOString(),
        needsLogin: false,
      });
      return this.status(accountId);
    } finally {
      entry.busy = false;
    }
  }

  private takeChannelPage(accountId:string){
    const tabs=this.channelPages.get(this.profile(accountId));
    const page=tabs?.get(accountId);
    if(!page||page.isClosed())throw new Error("频道验证标签页已关闭，请重试任务");
    // Once used by a task, retain this page on failure rather than navigating
    // it away during another task's channel verification.
    tabs!.delete(accountId);return page;
  }

  async withVideo(
    accountId: string,
    videoId: string,
    assertActive: () => Promise<void>,
    edit: (page: Page, assertActive: () => Promise<void>) => Promise<void>,
  ) {
    const url = youtubeVideoEditUrl(videoId);
    youtubeAccountId(accountId);
    return this.taskOperation(accountId, assertActive, async () => {
      await this.checkSession(accountId, assertActive);
      const entry = await this.open(accountId);
      entry.busy = true;
      try {
        const page = this.takeChannelPage(accountId);
        await assertActive();
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await verifyStudioChannel(page, this.credential(accountId).channelId);
        await edit(page, async () => {
          await assertActive();
          this.credential(accountId);
        });
        await assertActive();
        await closeCompletedPage(page, this.options().onCleanupWarning);
      } finally {
        // A failed task page stays open so the user can inspect or repair it.
        entry.busy = false;
      }
    });
  }

  async withUpload<T>(accountId: string, assertActive: () => Promise<void>, upload: (page: Page, channelId: string) => Promise<T>): Promise<T> {
    const profileId = this.profile(accountId);
    const requested = this.credential(accountId);
    // Serialize channel selection, then let uploads use dedicated tabs in parallel.
    const { page, channelId } = await this.taskOperation(accountId, assertActive, async () => {
      const current = this.credential(accountId);
      if ((requested.channelId && current.channelId !== requested.channelId) || current.channelKey !== requested.channelKey)
        throw new Error("任务使用的频道已改变，请重新检查账号");
      await this.checkSession(accountId, assertActive, false, this.uploads.has(profileId));
      const channelId = this.credential(accountId).channelId;
      const page = this.takeChannelPage(accountId);
      await assertActive();
      await verifyStudioChannel(page, channelId);
      const active = this.uploads.get(profileId) ?? { channelId, count: 0 };
      active.count++;
      this.uploads.set(profileId, active);
      return { page, channelId };
    }, () => this.credential(accountId).channelId || undefined);
    try {
      await assertActive();
      const result = await upload(page, channelId);
      await closeCompletedPage(page, this.options().onCleanupWarning);
      return result;
    } finally {
      const active = this.uploads.get(profileId)!;
      if (--active.count === 0) this.uploads.delete(profileId);
    }
  }

  async forget(accountId: string) {
    return this.exclusive(accountId, async () => {
      const profileId = this.profile(accountId);
      if ([...this.pending].some(([id, profile]) => id !== accountId && profile === profileId))
        throw new Error("请先完成其他频道的浏览器登录确认");
      const shared = Object.entries(this.options().all()).some(
        ([id, value]) => id !== accountId && (value.profileId ?? id) === profileId,
      ) || Boolean(this.options().savedLogins?.()[profileId]);
      const tab=this.channelPages.get(profileId)?.get(accountId);
      await tab?.close().catch(()=>{});this.channelPages.get(profileId)?.delete(accountId);
      if (!shared) {
        await this.entries.get(profileId)?.context.close();
        const root = path.resolve(this.options().directory);
        const target = path.resolve(root, profileId);
        const info = await lstat(target).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return undefined;
        });
        if (info) {
          if (
            info.isSymbolicLink() ||
            path.relative(await realpath(root), await realpath(target)) !== profileId
          )
            throw new Error("浏览器目录不安全，停止清理");
          await rm(target, { recursive: true, force: false });
        }
      }
      this.pending.delete(accountId);
      this.options().write(accountId, undefined);
    });
  }

  async close() {
    await Promise.allSettled([...this.manual.keys()].map(id=>this.stopManual(id)));
    this.pending.clear();
    await Promise.allSettled([...this.entries.values()].map((entry) => entry.context.close()));
  }
}
