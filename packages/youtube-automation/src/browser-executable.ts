import {stat} from "node:fs/promises";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import path from "node:path";
import os from "node:os";

export function youtubeBrowserFamily(file:string) {
  if(/(?:msedge|Microsoft Edge)/i.test(file))return "edge";
  if(/brave/i.test(file))return "brave";
  return "chrome";
}

async function usable(file:string) {return path.isAbsolute(file)&&await stat(file).then(info=>info.isFile(),()=>false);}
async function registered(name:string) {
  for(const hive of ["HKCU","HKLM"]){
    try{
      const {stdout}=await promisify(execFile)("reg.exe",["query",`${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`,"/ve"],{windowsHide:true,timeout:3000});
      const match=/REG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(stdout);
      const file=match?.[1]?.trim().replace(/^"(.*)"$/,"$1").replace(/%([^%]+)%/g,(_,key)=>process.env[key]??"");
      if(file&&await usable(file))return file;
    }catch{/* Try the other registration or known installation paths. */}
  }
}

export async function resolveYoutubeBrowserExecutable(configured="") {
  let explicit=configured.trim().replace(/^"(.*)"$/,"$1");
  if(process.platform==="darwin"&&explicit.endsWith(".app"))explicit=path.join(explicit,"Contents/MacOS",path.basename(explicit,".app"));
  const result=(file:string,source:"configured"|"detected")=>({path:file,name:youtubeBrowserFamily(file)==="edge"?"Microsoft Edge":youtubeBrowserFamily(file)==="brave"?"Brave":"Google Chrome",source});
  if(explicit){
    if(!await usable(explicit))throw new Error("浏览器程序不存在，请选择 Chrome 或 Edge 的可执行文件");
    return result(explicit,"configured");
  }
  const roots=[process.env.PROGRAMFILES,process.env["PROGRAMFILES(X86)"],process.env.LOCALAPPDATA].filter((value):value is string=>Boolean(value));
  const chrome=process.platform==="win32"?roots.map(root=>path.join(root,"Google/Chrome/Application/chrome.exe")):
    process.platform==="darwin"?["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",path.join(os.homedir(),"Applications/Google Chrome.app/Contents/MacOS/Google Chrome")]:["/usr/bin/google-chrome","/usr/bin/google-chrome-stable","/opt/google/chrome/chrome"];
  const edge=process.platform==="win32"?roots.map(root=>path.join(root,"Microsoft/Edge/Application/msedge.exe")):
    process.platform==="darwin"?["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",path.join(os.homedir(),"Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge")]:["/usr/bin/microsoft-edge","/usr/bin/microsoft-edge-stable","/opt/microsoft/msedge/msedge"];
  for(const [name,candidates] of [["msedge.exe",edge],["chrome.exe",chrome]] as const){
    for(const file of candidates)if(await usable(file))return result(file,"detected");
    if(process.platform==="win32"){const file=await registered(name);if(file)return result(file,"detected");}
  }
  throw new Error("未找到本地 Chrome 或 Edge，请安装浏览器或手动选择程序路径");
}

export async function testYoutubeBrowserExecutable(configured:string) {
  let browser:import("playwright").Browser|undefined;
  try{
    const found=await resolveYoutubeBrowserExecutable(configured);
    const {chromium}=await import("playwright");
    browser=await chromium.launch({chromiumSandbox:true,executablePath:found.path,headless:true,timeout:20_000});
    return {ok:true,message:`${found.name} 已通过本机启动测试（未测试 Google 网络）`,path:found.path,name:found.name};
  }catch(error){return {ok:false,message:`本地浏览器启动测试未通过。\n程序：${configured || "自动识别 Chrome / Edge"}\n原因：${(error as Error).message}\n处理建议：确认浏览器已安装、程序路径正确，并检查安全软件的拦截提示。`};}
  finally{await browser?.close().catch(()=>{});}
}
