import assert from "node:assert/strict";
import {mkdir,mkdtemp,writeFile,rm} from "node:fs/promises";
import {createRequire} from "node:module";
import {createServer} from "node:net";
import path from "node:path";
import {pathToFileURL} from "node:url";
import test from "node:test";
import {_electron} from "playwright";

test("built desktop starts the pipe backend and adds the customer's API account through the real UI",{timeout:90000},async()=>{
  const root=process.cwd();await mkdir(path.join(root,".cache"),{recursive:true});
  const directory=await mkdtemp(path.join(root,".cache/youtube-stdio-native-"));
  const reservation=createServer();await new Promise<void>(resolve=>reservation.listen(0,"127.0.0.1",resolve));
  const port=(reservation.address() as {port:number}).port;await new Promise<void>(resolve=>reservation.close(()=>resolve()));
  const bootstrap=path.join(directory,"bootstrap.mjs");
  await writeFile(bootstrap,`import {app} from 'electron';
app.setPath('userData',${JSON.stringify(path.join(directory,"profile"))});app.setAppPath(${JSON.stringify(root)});
app.on('browser-window-created',(_,window)=>{window.hide();window.webContents.setBackgroundThrottling(false);});
const Store=(await import('electron-store')).default;
const globalStore=new Store({name:'global-app-config'});
globalStore.set('config.runDataRoot',${JSON.stringify(path.join(directory,"runs"))});
globalStore.set('config.localMaterialRoot',${JSON.stringify(path.join(directory,"materials"))});
new Store({name:'baidu-netdisk-config'}).set('config.executablePath',${JSON.stringify(path.join(directory,"missing.exe"))});
new Store({name:'youtube-drama-config'}).set('config',{webPort:${port},pythonExecutable:${JSON.stringify(process.platform==="win32"?"python":"python3")},proxy:'',paused:true,browserExecutablePath:'',concurrency:{download:5,media:6,separation:4,upload:16}});
await import(${JSON.stringify(pathToFileURL(path.join(root,"dist-electron/main.js")).href)});
`);
  const electron=await _electron.launch({executablePath:createRequire(import.meta.url)("electron"),args:[bootstrap],
    env:Object.fromEntries(Object.entries(process.env).filter((entry):entry is [string,string]=>entry[0]!=="ELECTRON_RUN_AS_NODE"&&typeof entry[1]==="string"))});
  try{
    const page=await electron.firstWindow();page.setDefaultTimeout(15000);
    await page.waitForSelector(".app-workspace");
    await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1280,850));
    await page.evaluate(() => { location.hash = "/youtube-drama/config"; });
    await page.getByLabel("网盘下载并行数").waitFor({ state: "visible" });
    await page.waitForFunction(() => !document.querySelector<HTMLInputElement>('[aria-label="网盘下载并行数"]')?.disabled);
    assert.equal(await page.getByLabel("网盘下载并行数").inputValue(), "5");
    assert.equal(await page.getByLabel("视频处理并行数").inputValue(), "5");
    assert.equal(await page.getByLabel("人声分离并行数").inputValue(), "3");
    assert.equal(await page.getByLabel("视频上传并行数").inputValue(), "5");
    await page.getByLabel("网盘下载并行数").fill("2");
    await page.getByLabel("视频处理并行数").fill("3");
    await page.getByLabel("人声分离并行数").fill("1");
    await page.getByLabel("视频上传并行数").fill("4");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.waitForFunction(async () =>
      (await window.ipcRenderer.invoke("youtube-drama:config:get")).config.concurrency.upload === 4,
    );
    await page.evaluate(()=>{location.hash="/youtube-drama/accounts";});
    await page.getByRole("button",{name:"启动服务",exact:true}).click();
    await page.getByRole("button",{name:"停止服务",exact:true}).waitFor();
    const status=await page.evaluate(()=>window.ipcRenderer.invoke("youtube-drama:service:status"));
    assert.equal(status.running,true);assert.equal(status.transport,"stdio");
    const queue = await page.evaluate(() =>
      window.ipcRenderer.invoke("youtube-drama:api:request", "/api/tasks"),
    );
    assert.deepEqual(queue.settings.concurrency, { download: 2, media: 3, separation: 1, upload: 4 });
    await page.getByRole("button",{name:"添加 API 账号",exact:true}).click();
    await page.getByLabel("账号名称",{exact:true}).fill("温暖漫剧场");
    await page.getByRole("button",{name:"添加账号",exact:true}).click();
    await page.getByRole("dialog").waitFor({state:"hidden"});
    await page.getByText("温暖漫剧场",{exact:true}).first().waitFor();
    const accounts=await page.evaluate(()=>window.ipcRenderer.invoke("youtube-drama:api:request","/api/accounts"));
    assert.ok(accounts.accounts.some((account:{name:string})=>account.name==="温暖漫剧场"));
    assert.equal(await page.getByText(/ECONNREFUSED|进程管道未连接/).count(),0);
    const screenshot=await electron.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG().toString("base64"));
    await writeFile(path.join(root,".cache/youtube-stdio-native-accounts.png"),Buffer.from(screenshot,"base64"));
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
