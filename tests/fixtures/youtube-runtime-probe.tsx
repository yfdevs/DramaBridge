import React from "react";
import {createRoot} from "react-dom/client";
import {useYoutubeRuntime} from "../../src/pages/youtube-drama/use-youtube-runtime";
import {youtubeService} from "../../src/platforms/youtube-drama/service";
import {WorkspacePageActivity} from "../../src/components/workspace-toolbar";

const scenario={running:false,refreshFails:false,browserFails:false};
Object.assign(window,{youtubeProbe:scenario});
Object.defineProperty(window,"ipcRenderer",{value:{invoke:async(channel:string,route?:string)=>{
  if(channel==="youtube-drama:service:status")return {running:scenario.running,starting:false,installing:false,logDir:""};
  if(channel==="youtube-drama:service:start"){scenario.running=true;return {running:true};}
  if(channel==="youtube-drama:browser:test")return scenario.browserFails?{ok:false,message:"浏览器程序不存在"}:{ok:true,message:"浏览器本机启动测试通过"};
  if(channel==="youtube-drama:api:request"){
    if(scenario.refreshFails)throw new Error("fetch failed");
    if(route==="/api/tasks")return {tasks:[],settings:{paused:false}};
    if(route==="/api/accounts")return {accounts:[]};
    if(route==="/api/environment")return {ready:true};
    return {status:"idle"};
  }
  throw new Error(`Unexpected channel ${channel}`);
}}});

function Probe(){
  const model=useYoutubeRuntime();
  return <>
    <output id="model">{JSON.stringify({running:model.status.running,busy:model.busy,error:model.error,refreshError:model.refreshError,notice:model.notice,loading:model.loading})}</output>
    <button onClick={()=>void model.run(async()=>{
      const result=await youtubeService.testBrowser("");if(!result.ok)throw new Error(result.message);model.setNotice(result.message);
    },{refresh:false})}>test-browser</button>
    <button onClick={()=>void model.run(()=>youtubeService.start())}>start</button>
  </>;
}
createRoot(document.getElementById("root")!).render(<WorkspacePageActivity active><Probe/></WorkspacePageActivity>);
