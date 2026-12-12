import assert from "node:assert/strict";
import {existsSync} from "node:fs";
import {mkdir,mkdtemp,readFile,writeFile,rm} from "node:fs/promises";
import {createRequire} from "node:module";
import {createServer} from "node:net";
import path from "node:path";
import test from "node:test";
import {_electron} from "playwright";

test("packaged Windows application starts its shipped Python bridge and creates an API account",{timeout:90000},async context=>{
  const root=process.cwd();
  const version=(JSON.parse(await readFile(path.join(root,"package.json"),"utf8")) as {version:string}).version;
  const executable=path.join(root,"release",version,"win-unpacked","DramaBridge.exe");
  if(process.platform!=="win32"||!existsSync(executable)){context.skip("Build the Windows package before this verification");return;}
  await mkdir(path.join(root,".cache"),{recursive:true});
  const directory=await mkdtemp(path.join(root,".cache/youtube-packaged-stdio-"));
  const profile=path.join(directory,"profile");
  const reservation=createServer();await new Promise<void>(resolve=>reservation.listen(0,"127.0.0.1",resolve));
  const port=(reservation.address() as {port:number}).port;await new Promise<void>(resolve=>reservation.close(()=>resolve()));
  const environment=Object.fromEntries(Object.entries(process.env).filter((entry):entry is [string,string]=>entry[0]!=="ELECTRON_RUN_AS_NODE"&&typeof entry[1]==="string"));
  // Prepare isolated application settings using electron-store, never handwrite
  // customer config files and never install over the developer's application.
  const prepare=path.join(directory,"prepare.mjs");
  await writeFile(prepare,`import {app,BrowserWindow} from 'electron';app.setPath('userData',${JSON.stringify(profile)});
app.whenReady().then(async()=>{const Store=(await import('electron-store')).default;
const globalStore=new Store({name:'global-app-config'});
globalStore.set('config.runDataRoot',${JSON.stringify(path.join(directory,"runs"))});
globalStore.set('config.localMaterialRoot',${JSON.stringify(path.join(directory,"materials"))});
globalStore.set('config.baiduNetdiskAutoConnectOnStartup',false);
new Store({name:'youtube-drama-config'}).set('config',{webPort:${port},pythonExecutable:'python',proxy:'',paused:true,browserExecutablePath:''});
const window=new BrowserWindow({show:false});window.loadURL('about:blank');});`);
  const preparation=await _electron.launch({executablePath:createRequire(import.meta.url)("electron"),args:[prepare],env:environment});
  await preparation.firstWindow();await preparation.close();
  const electron=await _electron.launch({executablePath:executable,args:[`--user-data-dir=${profile}`],env:environment});
  try{
    await electron.evaluate(({app,BrowserWindow})=>{
      BrowserWindow.prototype.show=function(){};
      BrowserWindow.prototype.showInactive=function(){};
      for(const window of BrowserWindow.getAllWindows()){window.hide();window.webContents.setBackgroundThrottling(false);}
      app.on("browser-window-created",(_event,window)=>{window.hide();window.webContents.setBackgroundThrottling(false);});
    });
    const identity=await electron.evaluate(({app})=>({packaged:app.isPackaged,version:app.getVersion(),profile:app.getPath("userData")}));
    assert.equal(identity.packaged,true);assert.equal(identity.version,version);assert.equal(path.resolve(identity.profile),profile);
    const page=await electron.firstWindow();page.setDefaultTimeout(20000);
    await page.waitForSelector(".app-workspace");
    await page.evaluate(()=>{location.hash="/youtube-drama/config";});
    const chrome=path.join(process.env.PROGRAMFILES??"C:/Program Files","Google/Chrome/Application/chrome.exe");
    if(existsSync(chrome))await page.getByLabel("浏览器程序路径",{exact:true}).fill(chrome);
    await page.getByRole("button",{name:"测试浏览器",exact:true}).click();
    await page.getByText(/已通过本机启动测试/).first().waitFor();
    if(existsSync(chrome)){
      await page.getByRole("button",{name:"保存",exact:true}).click();
      await page.getByText("配置已保存",{exact:true}).first().waitFor();
    }
    await page.evaluate(()=>{location.hash="/youtube-drama/accounts";});
    await page.getByRole("button",{name:"启动服务",exact:true}).click();
    await page.getByRole("button",{name:"停止服务",exact:true}).waitFor();
    const status=await page.evaluate(()=>window.ipcRenderer.invoke("youtube-drama:service:status"));
    assert.equal(status.running,true);assert.equal(status.transport,"stdio");
    await page.getByRole("button",{name:"添加 API 账号",exact:true}).click();
    await page.getByLabel("账号名称",{exact:true}).fill("温暖漫剧场");
    await page.getByRole("button",{name:"添加账号",exact:true}).click();
    await page.getByRole("dialog").waitFor({state:"hidden"});
    await page.getByText("温暖漫剧场",{exact:true}).first().waitFor();
    const accounts=await page.evaluate(()=>window.ipcRenderer.invoke("youtube-drama:api:request","/api/accounts"));
    assert.ok(accounts.accounts.some((account:{name:string})=>account.name==="温暖漫剧场"));
    assert.equal(await page.getByText(/ECONNREFUSED|本机 YouTube 服务通信失败/).count(),0);
    const screenshot=await electron.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG().toString("base64"));
    await writeFile(path.join(root,".cache/youtube-packaged-stdio-accounts.png"),Buffer.from(screenshot,"base64"));
    // The Web client reaches the same queue through Electron and the pipe,
    // not through Python's callback listener.
    const webPageReady=electron.context().waitForEvent("page");
    await electron.evaluate(({BrowserWindow},url)=>{
      const window=new BrowserWindow({show:false,webPreferences:{nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}});
      void window.loadURL(url);
    },status.webUrls[0]);
    const webPage=await webPageReady;
    await webPage.getByRole("tab",{name:"账号",exact:true}).click();
    await webPage.getByText("温暖漫剧场",{exact:true}).first().waitFor();
    await webPage.getByRole("button",{name:"添加 API 账号",exact:true}).click();
    await webPage.getByLabel("账号名称",{exact:true}).fill("Web 管道验证");
    await webPage.getByRole("button",{name:"添加账号",exact:true}).click();
    await webPage.getByRole("dialog").waitFor({state:"hidden"});
    await webPage.getByText("Web 管道验证",{exact:true}).first().waitFor();
    await page.getByText("Web 管道验证",{exact:true}).first().waitFor();
    await page.getByRole("button",{name:"停止服务",exact:true}).click();
    await page.getByRole("button",{name:"启动服务",exact:true}).waitFor();
    await page.getByRole("button",{name:"启动服务",exact:true}).click();
    await page.getByRole("button",{name:"停止服务",exact:true}).waitFor();
    await page.getByText("温暖漫剧场",{exact:true}).first().waitFor();
  }finally{
    const page=await electron.firstWindow().catch(()=>null);
    await page?.evaluate(()=>window.ipcRenderer.invoke("youtube-drama:service:stop")).catch(()=>{});
    await electron.close();
    await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});
