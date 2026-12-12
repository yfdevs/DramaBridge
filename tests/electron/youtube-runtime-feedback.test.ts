import assert from "node:assert/strict";
import {mkdir,writeFile} from "node:fs/promises";
import {createRequire} from "node:module";
import path from "node:path";
import {pathToFileURL} from "node:url";
import test from "node:test";
import {build} from "vite-plus";
import {_electron} from "playwright";

test("browser and startup success survive independent page refresh errors",{timeout:45000},async()=>{
  const directory=path.resolve(".cache/youtube-runtime-feedback");
  await mkdir(directory,{recursive:true});
  await build({configFile:false,logLevel:"error",define:{"process.env.NODE_ENV":JSON.stringify("production")},resolve:{alias:{"@":path.resolve("src")}},build:{
    outDir:path.join(directory,"bundle"),lib:{entry:path.resolve("tests/fixtures/youtube-runtime-probe.tsx"),formats:["iife"],name:"RuntimeProbe",fileName:()=>"probe.js"}}});
  await writeFile(path.join(directory,"index.html"),'<meta charset="utf-8"><div id="root"></div><script src="bundle/probe.js"></script>');
  const bootstrap=path.join(directory,"bootstrap.mjs");
  await writeFile(bootstrap,`import {app,BrowserWindow} from 'electron';app.setPath('userData',${JSON.stringify(path.join(directory,"profile"))});app.whenReady().then(()=>{const w=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});w.loadURL(${JSON.stringify(pathToFileURL(path.join(directory,"index.html")).href)});});`);
  const electron=await _electron.launch({executablePath:createRequire(import.meta.url)("electron"),args:[bootstrap],
    env:Object.fromEntries(Object.entries(process.env).filter((entry):entry is [string,string]=>entry[0]!=="ELECTRON_RUN_AS_NODE"&&typeof entry[1]==="string"))});
  try{
    const page=await electron.firstWindow();
    page.setDefaultTimeout(6000);
    await page.waitForLoadState("load");
    await page.waitForFunction(()=>document.querySelector("#model")?.textContent?.includes('"loading":false'));
    await page.evaluate("window.youtubeProbe.refreshFails=true");
    await page.getByRole("button",{name:"test-browser",exact:true}).click();
    await page.waitForFunction(()=>document.querySelector("#model")?.textContent?.includes("浏览器本机启动测试通过"));
    let model=JSON.parse(await page.locator("#model").innerText());
    assert.equal(model.error,"");assert.equal(model.busy,false);
    await page.getByRole("button",{name:"start",exact:true}).click();
    await page.waitForFunction(()=>document.querySelector("#model")?.textContent?.includes("部分页面数据未能更新"));
    model=JSON.parse(await page.locator("#model").innerText());
    assert.equal(model.running,true);assert.equal(model.error,"");assert.equal(model.busy,false);
    await page.evaluate("window.youtubeProbe.browserFails=true");
    await page.getByRole("button",{name:"test-browser",exact:true}).click();
    await page.waitForFunction(()=>document.querySelector("#model")?.textContent?.includes('"error":"浏览器程序不存在"'));
    model=JSON.parse(await page.locator("#model").innerText());
    assert.equal(model.error,"浏览器程序不存在");
  }finally{await electron.close();}
});
