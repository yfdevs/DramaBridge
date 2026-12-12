import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { _electron } from "playwright";
import { YoutubeWebServer, type Json } from "../../packages/youtube-automation/src/index.js";

test("task details show the actual local failure, correct old labels, and distinguish refresh failures", {timeout:60000}, async () => {
  const directory = path.resolve(".cache/youtube-task-details-review");
  await mkdir(directory, {recursive:true});
  const reservation = createServer();
  await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as {port:number}).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const raw = String.raw`Command '['ffprobe', '-v', 'error', '-show_packets', 'D:\.drama-runs\youtube-drama\work\全集_原片.partial.mp4']' timed out after 30 seconds`;
  const task = {
    id: "bf056624-5ac6-450c-9a37-2ee5b2dad1db", status:"failed",
    payload:{resourceName:"测试短剧 · 全集",mode:"merge",accountName:"测试频道",title:"测试短剧",uploadMethod:"api"},
    error:"无法连接 Google", progress:{stage:"merging",failure:{code:"NETWORK_ERROR",title:"无法连接 Google",
      reason:"旧分类",action:"检查 Google 代理",detail:raw,exitCode:1,stage:"merging"}},
    logs:`开始 / 恢复任务\ninvalid_grant\n开始 / 恢复任务\n[开始] 合并视频\n${raw}\nBearer FAKE_SECRET`,
    created:"2026-12-12T10:00:00Z",updated:"2026-12-12T10:10:00Z",
    timings:{stages:{merging:{elapsedSeconds:35,runs:1,lastOutcome:"failed"}}},
  };
  let refreshFailure = false;
  const server = new YoutubeWebServer();
  await server.start({port,directory:path.resolve("dist"),status:()=>({running:true,starting:false,installing:false,logDir:""}),
    request:async(route):Promise<Json>=>{
      if(route==="/api/tasks")return {tasks:[task],settings:{paused:false}};
      if(route==="/api/accounts")return {accounts:[]};
      if(route==="/api/environment")return {ready:true,modules:{}};
      if(route==="/api/oauth/status")return {status:"idle"};
      if(route===`/api/tasks/${task.id}`){
        if(refreshFailure)throw new Error("测试：详情服务暂时不可用");
        return task;
      }
      throw new Error(`Unexpected route ${route}`);
    }});
  const bootstrap = path.join(directory,"bootstrap.mjs");
  await writeFile(bootstrap,`import {app,BrowserWindow} from 'electron';app.setPath('userData',${JSON.stringify(path.join(directory,"profile"))});app.whenReady().then(()=>{const window=new BrowserWindow({show:false,width:1280,height:850,webPreferences:{backgroundThrottling:false}});window.loadURL('http://127.0.0.1:${port}');});`);
  const electron = await _electron.launch({executablePath:createRequire(import.meta.url)("electron"),args:[bootstrap],
    env:Object.fromEntries(Object.entries(process.env).filter((entry):entry is [string,string]=>entry[0]!=="ELECTRON_RUN_AS_NODE"&&typeof entry[1]==="string"))});
  try {
    const page = await electron.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await electron.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
    await page.emulateMedia({reducedMotion:"reduce"});
    page.setDefaultTimeout(10000);
    const capture = async (name:string) => {
      const png = await electron.evaluate(async ({BrowserWindow}) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, {stayHidden:true,stayAwake:true})).toPNG().toString('base64'));
      await writeFile(path.join(directory,name),Buffer.from(png as string,"base64"));
    };
    const errors:string[]=[];
    page.on("pageerror",error=>errors.push(error.message));
    await page.getByRole("button",{name:task.payload.resourceName,exact:true}).filter({visible:true}).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading",{name:"本地视频检查超时",exact:true}).waitFor();
    assert.match(await dialog.innerText(),/ffprobe 检查「全集_原片.partial.mp4」超过 30 秒/);
    assert.doesNotMatch(await dialog.innerText(),/无法连接 Google|检查 Google 代理/);
    await capture("desktop.png");
    await dialog.getByText("原始错误与技术信息",{exact:true}).click();
    assert.match(await dialog.innerText(),/MEDIA_PROBE_TIMEOUT/);
    assert.match(await dialog.innerText(),/退出状态，不代表具体原因/);
    await dialog.getByText("本次执行记录",{exact:true}).click();
    assert.doesNotMatch(await dialog.innerText(),/FAKE_SECRET|invalid_grant/);
    await page.evaluate("Object.defineProperty(navigator, 'clipboard', {configurable:true,value:{writeText:async function(value){window.copied=value;}}})");
    await dialog.getByRole("button",{name:"复制诊断信息"}).click();
    const copied = await page.evaluate(()=>(window as unknown as {copied:string}).copied);
    assert.match(copied,/ffprobe/);assert.match(copied,/任务编号/);assert.doesNotMatch(copied,/FAKE_SECRET|invalid_grant/);
    await dialog.getByText("原始错误与技术信息",{exact:true}).click();
    await dialog.getByText("本次执行记录",{exact:true}).click();
    await electron.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setContentSize(375,812));
    await page.waitForFunction(() => window.innerWidth === 375, undefined, {polling:50});
    assert.equal(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth),true);
    await capture("narrow.png");
    await page.evaluate(()=>{document.documentElement.classList.add("dark");document.documentElement.style.colorScheme="dark";});
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[role=dialog]')!).backgroundColor === "rgb(25, 25, 25)", undefined, {polling:50});
    await capture("dark.png");
    await electron.evaluate(({BrowserWindow}) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setContentSize(1280,850);
      window.webContents.setZoomFactor(2);
    });
    await page.waitForFunction(() => window.innerWidth === 640 && window.devicePixelRatio >= 2, undefined, {polling:50});
    assert.equal(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth),true);
    await dialog.locator(".overflow-y-auto").first().evaluate(element => {element.scrollTop=0;});
    await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    await capture("zoom-200.png");
    refreshFailure=true;
    await dialog.getByText("详情更新失败，当前显示上次记录。此问题不代表任务执行失败。",{exact:true}).waitFor();
    assert.match(await dialog.innerText(),/本地视频检查超时/);
    refreshFailure=false;
    await dialog.getByRole("button",{name:"重新读取详情"}).click();
    await dialog.getByRole("button",{name:"重新读取详情"}).waitFor({state:"hidden"});
    await dialog.getByRole("button",{name:"关闭",exact:true}).click();
    await dialog.waitFor({state:"hidden"});
    assert.deepEqual(errors,[]);
  } finally {
    await electron.close();
    await server.stop();
  }
});
