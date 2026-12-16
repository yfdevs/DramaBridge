import type {Page} from "playwright";

type ExpectedUpload = {title:string;privacy:"private"|"unlisted"|"public"};
export type StudioUploadVerification =
  | {kind:"confirmed"}
  | {kind:"blocked";reason:string;pendingSave?:boolean;canResume?:boolean;titleMismatch?:boolean}
  | {kind:"unavailable";reason:string;retryable?:boolean};

type StudioVideo = {videoId?:string;channelId?:string;title?:string;privacy?:string;draftStatus?:string;status?:string};
type StudioQuery = {status:number;videos?:StudioVideo[];issue?:"context"|"auth"|"network"|"schema"};

/** Only explicit persisted metadata can confirm an upload. Playback is not evidence of saving. */
export function classifyStudioUpload(query:StudioQuery, channelId:string, videoId:string, expected:ExpectedUpload, transferOnly=false):StudioUploadVerification {
  if(query.issue || query.status!==200) return {kind:"unavailable",
    reason:query.status===401||query.status===403 ? "Studio 数据接口未通过当前频道身份验证"
      : query.issue==="context" ? "Studio 数据接口的页面上下文尚未就绪"
      : query.issue==="auth" ? "当前页面未提供 Studio 请求所需的登录身份"
      : query.issue==="schema" ? "Studio 数据接口返回的结构无法识别"
      : `Studio 数据接口暂不可用${query.status ? `（HTTP ${query.status}）` : ""}`,
    retryable:query.issue==="network"||query.status===408||query.status===429||query.status>=500};
  if(!Array.isArray(query.videos)) return {kind:"unavailable",reason:"Studio 数据接口缺少视频列表"};
  if(query.videos.length===0) return {kind:"unavailable",reason:"Studio 数据接口尚未返回原视频，不能据此认定视频不存在",retryable:true};
  const matches=query.videos.filter(video=>video.videoId===videoId);
  if(matches.length!==1 || query.videos.length!==1) return {kind:"unavailable",reason:"Studio 数据接口未返回唯一匹配的视频编号"};
  const video=matches[0];
  if(!video.channelId||!video.status)
    return {kind:"unavailable",reason:"Studio 数据接口缺少频道或视频状态，尚不能确认结果"};
  if(video.channelId!==channelId) return {kind:"blocked",reason:"数据接口确认原视频所属频道与任务绑定频道不同"};
  if(["VIDEO_STATUS_DELETED","VIDEO_STATUS_FAILED","VIDEO_STATUS_REJECTED"].includes(video.status))
    return {kind:"blocked",reason:`数据接口报告原视频状态为 ${video.status}，请核对原视频`};
  // The filename and channel defaults belong to Studio on the upload-only path.
  if(transferOnly) return ["VIDEO_STATUS_PROCESSING","VIDEO_STATUS_PROCESSED"].includes(video.status)
    ? {kind:"confirmed"} : {kind:"blocked",reason:"尚未确认原视频已完成文件传输，请在 Studio 核对"};
  if(typeof video.title!=="string" || !video.privacy || !video.draftStatus)
    return {kind:"unavailable",reason:"原视频资料不完整"};
  if(video.title.replace(/\s+/g," ").trim()!==expected.title.replace(/\s+/g," ").trim())
    return {kind:"blocked",reason:"数据接口确认原视频完整标题与任务不一致，请核对原视频",titleMismatch:true};
  if(video.draftStatus!=="DRAFT_STATUS_NONE") {
    if(!["DRAFT_STATUS_PRIVATE","DRAFT_STATUS_UNLISTED","DRAFT_STATUS_PUBLIC","DRAFT_STATUS_SCHEDULED"].includes(video.draftStatus))
      return {kind:"unavailable",reason:`数据接口返回了无法识别的草稿状态（${/^[A-Z0-9_]{1,80}$/.test(video.draftStatus)?video.draftStatus:"未知格式"}），尚不能自动恢复保存`};
    if(!["VIDEO_PRIVACY_PRIVATE","VIDEO_PRIVACY_UNLISTED","VIDEO_PRIVACY_PUBLIC"].includes(video.privacy))
      return {kind:"unavailable",reason:"原草稿的公开范围无法识别，尚不能自动恢复保存"};
    return {kind:"blocked",reason:`数据接口确认原视频仍为草稿（${video.draftStatus}），请完成原草稿后重试原任务`,
      pendingSave:true,canResume:video.status==="VIDEO_STATUS_PROCESSED"};
  }
  const privacy={private:"VIDEO_PRIVACY_PRIVATE",unlisted:"VIDEO_PRIVACY_UNLISTED",public:"VIDEO_PRIVACY_PUBLIC"}[expected.privacy];
  if(video.privacy!==privacy) return {kind:"blocked",reason:"数据接口确认原视频公开范围与任务不一致，请核对原视频"};
  // UPLOADED can still cover transfer/processing states in Studio. Keep the UI
  // fallback for those states rather than treating an allocated ID as completion.
  if(video.status!=="VIDEO_STATUS_PROCESSED") return {kind:"unavailable",reason:"原视频尚未达到可直接确认的处理状态"};
  return {kind:"confirmed"};
}

async function queryStudioUpload(page:Page,videoId:string):Promise<StudioQuery> {
  // The read endpoint, request mask and draft enum were recovered from Studio's
  // shipped JS (2026-12-07). No mutation endpoint is used. Internal API drift
  // returns unavailable and falls back to independent visible-page verification.
  try {
    return await page.evaluate(async ({videoId}) => {
      if(location.origin!=="https://studio.youtube.com") return {status:0,issue:"context" as const};
      const config=(window as unknown as {ytcfg?:{get(key:string):unknown}}).ytcfg;
      if(!config?.get) return {status:0,issue:"context" as const};
      const raw=config.get("INNERTUBE_CONTEXT") as {client?:Record<string,unknown>;user?:Record<string,unknown>}|undefined;
      const clientName=config.get("INNERTUBE_CONTEXT_CLIENT_NAME")??raw?.client?.clientName;
      const clientVersion=config.get("INNERTUBE_CONTEXT_CLIENT_VERSION")??raw?.client?.clientVersion;
      if(!clientName||typeof clientVersion!=="string"||!clientVersion) return {status:0,issue:"context" as const};
      const session=String(config.get("SESSION_INDEX")??"0");
      const delegated=config.get("DELEGATED_SESSION_ID");
      if(!/^\d{1,3}$/.test(session)||delegated!==undefined&&delegated!==null&&delegated!==""&&!/^\d{10,30}$/.test(String(delegated)))
        return {status:0,issue:"auth" as const};
      const cookies=new Map(document.cookie.split(";").map(part=>{const at=part.indexOf("=");return [part.slice(0,at).trim(),part.slice(at+1)]}));
      const globals=window as unknown as Record<string,unknown>;
      const primary=globals.__SAPISID||cookies.get("SAPISID")||globals.__3PSAPISID||cookies.get("__Secure-3PAPISID");
      const credentials=[
        ["SAPISIDHASH",primary],
        ["SAPISID1PHASH",globals.__1PSAPISID||cookies.get("__Secure-1PAPISID")],
        ["SAPISID3PHASH",globals.__3PSAPISID||cookies.get("__Secure-3PAPISID")],
      ];
      const timestamp=Math.floor(Date.now()/1000),authorization:string[]=[];
      for(const [scheme,cookie] of credentials) {
        if(typeof cookie!=="string"||!cookie) continue;
        const digest=await crypto.subtle.digest("SHA-1",new TextEncoder().encode(`${timestamp} ${cookie} ${location.origin}`));
        const hex=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,"0")).join("");
        authorization.push(`${scheme} ${timestamp}_${hex}`);
      }
      if(!authorization.length) return {status:0,issue:"auth" as const};
      const client={...raw?.client,clientName,clientVersion,hl:config.get("INNERTUBE_CONTEXT_HL")??raw?.client?.hl,
        gl:config.get("INNERTUBE_CONTEXT_GL")??raw?.client?.gl,utcOffsetMinutes:-new Date().getTimezoneOffset()};
      const user={...raw?.user};
      if(delegated) user.onBehalfOfUser=String(delegated);
      const delegation=config.get("DELEGATION_CONTEXT"),serialized=config.get("INNERTUBE_CONTEXT_SERIALIZED_DELEGATION_CONTEXT");
      if(delegation) {user.delegationContext=delegation;if(serialized) user.serializedDelegationContext=serialized;}
      const headers:Record<string,string>={"Content-Type":"application/json",Authorization:authorization.join(" "),
        "X-Goog-AuthUser":session,"X-Origin":location.origin};
      if(delegated) headers["X-Goog-PageId"]=String(delegated);
      const body={context:{client,user,request:{returnLogEntry:true}},videoIds:[videoId],failOnError:true,criticalRead:true,
        mask:{videoId:true,channelId:true,title:true,privacy:true,draftStatus:true,status:true}};
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8_000);
      try {
        const response=await fetch("/youtubei/v1/creator/get_creator_videos?alt=json",{
          method:"POST",credentials:"include",headers,body:JSON.stringify(body),signal:controller.signal,redirect:"error"});
        if(!response.ok) return {status:response.status};
        const text=await response.text();
        if(text.length>1_000_000) return {status:response.status,issue:"schema" as const};
        const data=JSON.parse(text.replace(/^\)\]\}'\s*/,"")) as {videos?:Record<string,unknown>[];error?:unknown};
        if(data.error||!Array.isArray(data.videos)||data.videos.length>2) return {status:200,issue:"schema" as const};
        const videos=[];
        for(const item of data.videos) {
          if(!item||typeof item!=="object"||Array.isArray(item)) return {status:200,issue:"schema" as const};
          const video:Record<string,string>={};
          for(const field of ["videoId","channelId","title","privacy","draftStatus","status"])
            if(typeof item[field]==="string") video[field]=item[field] as string;
          videos.push(video);
        }
        // Only verification fields leave the page; cookies, headers, full
        // response bodies and browser configuration never enter task logs.
        return {status:200,videos};
      } catch {return {status:0,issue:"network" as const};}
      finally {clearTimeout(timer);}
    },{videoId});
  } catch {return {status:0,issue:"network"};}
}

export async function verifyYoutubeStudioUpload(page:Page,channelId:string,videoId:string,expected:ExpectedUpload,
  assertActive:()=>Promise<void>,options:{waitForSave?:boolean;transferOnly?:boolean}={}):Promise<StudioUploadVerification> {
  if(!/^UC[A-Za-z0-9_-]{22}$/.test(channelId)||!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error("无效的频道或视频编号");
  for(let attempt=0;attempt<3;attempt++) {
    await assertActive();
    const result=classifyStudioUpload(await queryStudioUpload(page,videoId),channelId,videoId,expected,options.transferOnly);
    await assertActive();
    // A critical read immediately after clicking Save can still precede the
    // in-flight mutation. Briefly re-read pending metadata on that path only.
    const retry=result.kind==="unavailable" ? result.retryable : result.kind==="blocked"&&result.pendingSave&&options.waitForSave;
    if(attempt===2&&result.kind==="blocked"&&result.pendingSave&&options.waitForSave)
      return {kind:"unavailable",reason:"提交后的草稿状态尚未同步，继续核对 Studio 保存结果"};
    if(!retry||attempt===2) return result;
    await page.waitForTimeout(1_000*(attempt+1));
  }
  return {kind:"unavailable",reason:"Studio 数据接口核对未完成"};
}
