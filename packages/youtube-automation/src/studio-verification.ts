import type {Page} from "playwright";
export class YoutubeChannelAccessError extends Error {}

export type StudioSnapshot={url:string;channelName:string;accountButton:boolean;channelLinks:string[];accessDenied?:boolean};
export function studioSnapshotStatus(snapshot:StudioSnapshot,expected:string):"ready"|"loading"|"wrong-channel"|"login-required"|"access-denied" {
  let current:URL;
  try{current=new URL(snapshot.url);}catch{return "loading";}
  if(current.origin!=="https://studio.youtube.com")return "login-required";
  if(snapshot.accessDenied)return "access-denied";
  const channelIds=snapshot.channelLinks.flatMap(href=>{
    try{const url=new URL(href,current.origin);const id=url.origin===current.origin?/^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/|$)/.exec(url.pathname)?.[1]:undefined;return id?[id]:[];}catch{return [];}
  });
  if(channelIds.length&&!channelIds.includes(expected))return "wrong-channel";
  if(snapshot.channelName.trim()&&channelIds.includes(expected))return "ready";
  return "loading";
}

export async function verifyYoutubeStudioChannel(page:Page,channelId:string) {
  const deadline=Date.now()+30000;
  while(Date.now()<deadline){
    // A literal keeps bundlers' function-name helpers out of browser execution.
    const snapshot=await page.evaluate<StudioSnapshot>(`(() => {
      function deep(root,selector){
        const found=Array.from(root.querySelectorAll(selector));
        if(root instanceof Element&&root.shadowRoot)found.push(...deep(root.shadowRoot,selector));
        for(const node of root.querySelectorAll('*'))if(node.shadowRoot)found.push(...deep(node.shadowRoot,selector));
        return found;
      }
      const drawer=document.querySelector('ytcp-navigation-drawer')??deep(document,'ytcp-navigation-drawer')[0];
      return {
        url:location.href,
        accessDenied:!!document.querySelector('#selectaccount-link')||/你无权查看此页面|You don.t have permission to (?:view|access) this page/i.test(document.body.innerText),
        channelName:drawer?deep(drawer,'#entity-name,#channel-name')[0]?.textContent?.trim()??"":"",
        accountButton:!!document.querySelector('button[aria-label="Account"],button[aria-label="账号"]'),
        channelLinks:drawer?deep(drawer,'a[href],[role="menuitem"][href]').map(el=>el.getAttribute('href')??""):[]
      };
    })()`);
    const status=studioSnapshotStatus(snapshot,channelId);
    if(status==="ready")return;
    if(status==="access-denied")throw new YoutubeChannelAccessError("当前 Google 账号无权访问此频道，请在浏览器中选择有权限的账号或频道，再重试确认");
    if(status==="wrong-channel")throw new Error("Studio 当前显示的频道与所选频道不同，请切换到正确频道后重试确认");
    if(status==="login-required")throw new Error("浏览器尚未进入已登录的 YouTube Studio，请完成 Google 登录后重试确认");
    await page.waitForTimeout(500);
  }
  throw new Error("YouTube Studio 的频道导航尚未加载完成，请在浏览器中完成欢迎或设置提示后重试确认；登录资料已保留");
}
