import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir } from "node:fs/promises";
import {resolveYoutubeBrowserExecutable} from "./browser-executable.js";
import path from "node:path";

const delay=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
const powershell=(script:string)=>promisify(execFile)("powershell.exe",["-NoProfile","-NonInteractive","-Command",script],{windowsHide:true,timeout:10000});
export function browserProfileProcessPattern(directory:string){
  return `--user-data-dir(?:=|\\s+)"?${path.resolve(directory).replace(/[.*+?^${}()|[\]\\]/g,"\\$&")}(?:"|\\s|$)`;
}
async function profileWindows(directory:string):Promise<{id:number;title:string}[]>{
  const pattern=browserProfileProcessPattern(directory).replace(/'/g,"''");
  const {stdout}=await powershell(`$items=@(Get-CimInstance Win32_Process -Filter "name='msedge.exe' OR name='chrome.exe' OR name='brave.exe'" | Where-Object {$_.CommandLine -match '${pattern}' -and $_.CommandLine -notmatch '--type='} | ForEach-Object {$p=Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue;if($p){[pscustomobject]@{id=$p.Id;title=$p.MainWindowTitle}}});ConvertTo-Json -InputObject $items -Compress`);
  return JSON.parse(stdout.trim()||"[]");
}

export type ManualChromeLogin = { closed: Promise<void>; close(): Promise<void>; isStudioWindow?():Promise<boolean>;browserExecutablePath?:string };

/** Sign-in runs in ordinary installed Chrome, without an automation connection.
 * The user closes this dedicated window after completing Google's own checks.
 */
export async function openManualChromeLogin(directory: string, proxy: string, configuredBrowser=""): Promise<ManualChromeLogin> {
  const {path:executable}=await resolveYoutubeBrowserExecutable(configuredBrowser);
  await mkdir(directory, {recursive:true});
  const args = [`--user-data-dir=${directory}`, "--no-first-run", "--no-default-browser-check", "--disable-background-mode", "--disable-extensions", "--new-window"];
  if (proxy) args.push(`--proxy-server=${proxy}`);
  args.push("https://www.youtube.com/channel_switcher?next=https%3A%2F%2Fstudio.youtube.com%2F");
  const child = spawn(executable, args, {stdio:"ignore",windowsHide:false});
  const exited = new Promise<void>((resolve,reject) => {
    child.once("error", () => reject(new Error("无法打开本地浏览器登录窗口")));
    child.once("exit", () => resolve());
  });
  void exited.catch(()=>{});
  let latest:{id:number;title:string}[]=[];
  // Edge can relaunch under a different PID; only the profile owner defines its lifetime.
  const closed=process.platform==="win32"?(async()=>{
    let seen=false,absent=0;const started=Date.now();
    while(true){
      try{latest=await profileWindows(directory);}catch{await delay(1000);continue;}
      if(latest.length){seen=true;absent=0;}
      else if(seen||Date.now()-started>10000){if(++absent>=3)return;}
      await delay(1000);
    }
  })():exited.then(()=>delay(1500));
  // Attach before returning, so early launch errors cannot become unhandled.
  void closed.catch(() => {});
  await new Promise<void>((resolve,reject) => { child.once("spawn",resolve); child.once("error",reject); });
  return {closed,browserExecutablePath:executable,
    ...(process.platform === "win32" ? {async isStudioWindow() {
      return latest.some(item=>/ - YouTube Studio(?: - |$)/i.test(item.title));
    }} : {}),
    async close() {
      if(process.platform==="win32"){
        for(const item of await profileWindows(directory)){
          // Without /F, taskkill requests a normal window close. Unlike
          // Process.CloseMainWindow it also works across Edge's relaunch boundary.
          await promisify(execFile)("taskkill.exe",["/PID",String(item.id)],{windowsHide:true,timeout:5000}).catch(()=>{throw new Error("请关闭本次 YouTube 专用浏览器窗口后继续");});
        }
      }else if(child.exitCode===null&&child.signalCode===null)child.kill("SIGTERM");
      let timer:ReturnType<typeof setTimeout>|undefined;
      try {await Promise.race([closed,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("请手动关闭本次专用浏览器窗口后继续")),15000);})]);}
      finally {clearTimeout(timer);}
    }
  };
}
