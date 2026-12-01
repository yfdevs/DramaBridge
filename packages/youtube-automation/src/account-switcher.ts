export type YoutubeChannelChoice={name:string;key:string;channelId?:string;googleAccount?:string;identityUrl:string};
const channelIdPattern=/^UC[A-Za-z0-9_-]{22}$/;
const record=(value:unknown):Record<string,any>=>value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,any>:{};
function text(value:unknown){const item=record(value);return typeof item.simpleText==="string"?item.simpleText:Array.isArray(item.runs)?item.runs.map((run:any)=>run.text??"").join(""):"";}

/** Persist only public identity selectors, never returned session tokens. */
export function youtubeIdentityUrl(raw:string,pageId?:string){
  let source:URL;try{source=new URL(raw,"https://www.youtube.com");}catch{throw new Error("频道身份地址无效，请重新同步频道");}
  if(source.origin!=="https://www.youtube.com"||source.pathname!=="/signin")throw new Error("频道身份地址无效，请重新同步频道");
  const authUser=source.searchParams.get("authuser")??"0";
  const target=pageId??source.searchParams.get("pageid");
  if(!/^\d{1,3}$/.test(authUser)||(target&&!/^\d{10,30}$/.test(target)))throw new Error("频道身份参数无效，请重新同步频道");
  if(pageId&&source.searchParams.has("pageid")&&source.searchParams.get("pageid")!==pageId)throw new Error("频道身份参数不一致，请重新同步频道");
  const url=new URL("https://www.youtube.com/signin");
  url.searchParams.set("action_handle_signin","true");url.searchParams.set("authuser",authUser);
  if(target)url.searchParams.set("pageid",target);
  url.searchParams.set("next","https://studio.youtube.com/");url.searchParams.set("feature","masthead_switcher");url.searchParams.set("skip_identity_prompt","true");
  return url.href;
}

export function parseYoutubeAccountSwitcher(value:unknown,currentChannelId?:string):YoutubeChannelChoice[]{
  const root=record(value);
  if(root.code!=="SUCCESS"||!root.data)throw new Error("频道列表接口未返回成功结果，请确认 Google 登录后重试");
  const result:YoutubeChannelChoice[]=[];
  function email(value:unknown,depth=0):string|undefined{
    if(depth>25)return;
    if(typeof value==="string"&&/^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(value))return value;
    if(value&&typeof value==="object")for(const child of Object.values(value)){const found=email(child,depth+1);if(found)return found;}
  }
  const fallbackEmail=email(root.data);
  function visit(value:unknown,owner:string|undefined,depth=0){
    if(!value||typeof value!=="object"||depth>40)return;
    if(Array.isArray(value)){value.forEach(child=>visit(child,owner,depth+1));return;}
    const node=record(value);
    const localOwner=node.googleAccountHeaderRenderer?email(node.googleAccountHeaderRenderer)??owner:node.header?email(node.header)??owner:owner;
    const item=record(node.accountItem??node.accountItemRenderer);
    if(Object.keys(item).length){
      if(item.isDisabled||item.hasChannel===false)return;
      const name=text(item.accountName).replace(/(?:\s*[(（]\s*[)）])+\s*$/u,"").trim();
      const endpoint=record(record(item.serviceEndpoint).selectActiveIdentityEndpoint);
      const tokens=Array.isArray(endpoint.supportedTokens)?endpoint.supportedTokens:[];
      const signin=tokens.find((token:any)=>record(token).accountSigninToken)?.accountSigninToken?.signinUrl;
      const pageId=tokens.find((token:any)=>record(token).pageIdToken)?.pageIdToken?.pageId;
      if(!name||typeof signin!=="string")return;
      const identityUrl=youtubeIdentityUrl(signin,typeof pageId==="string"?pageId:undefined);
      const explicit=item.channelId??record(item.browseEndpoint).browseId;
      // nextNavigationEndpoint often points to the CURRENT channel for every item.
      const channelId=typeof explicit==="string"&&channelIdPattern.test(explicit)?explicit:
        item.isSelected&&currentChannelId&&channelIdPattern.test(currentChannelId)?currentChannelId:undefined;
      const key=text(item.channelHandle).trim()||channelId||`identity:${new URL(identityUrl).searchParams.get("authuser")}:${pageId??"personal"}`;
      const googleAccount=localOwner??fallbackEmail;
      result.push({name,key,identityUrl,...(channelId?{channelId}:{}),...(googleAccount?{googleAccount}:{})});return;
    }
    for(const child of Object.values(node))visit(child,localOwner,depth+1);
  }
  visit(root.data,fallbackEmail);
  return [...new Map(result.map(item=>[item.key,item])).values()];
}
