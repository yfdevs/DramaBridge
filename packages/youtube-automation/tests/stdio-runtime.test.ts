import assert from "node:assert/strict";
import {cp,mkdir,mkdtemp,readFile,writeFile,rm} from "node:fs/promises";
import {createConnection} from "node:net";
import path from "node:path";
import os from "node:os";
import {fileURLToPath} from "node:url";
import {test} from "node:test";
import {YoutubePythonRuntime} from "../src/index.js";

test("accounts, task controls, callbacks and restart work while the Python TCP port refuses all connections",{timeout:30000},async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"youtube-stdio-refused-"));
  const runtime=new YoutubePythonRuntime();const logs:string[]=[];const settings:unknown[]=[];
  try{
    const source=path.join(root,"source");const app=path.join(source,"app");
    await mkdir(app,{recursive:true});
    await cp(fileURLToPath(new URL("../python/app",import.meta.url)),app,{recursive:true,filter:name=>!name.includes("__pycache__")&&!name.endsWith(".pyc")});
    await writeFile(path.join(app,"bridge_impl.py"),await readFile(path.join(app,"desktop_bridge.py")));
    // Exercise the real Python handlers and queue. Only close the callback TCP
    // listener and stub dependency readiness; no video processing is started.
    await writeFile(path.join(app,"desktop_bridge.py"),`import json,sys\nimport bridge_impl as bridge
class ClosedTCPServer(bridge.ThreadingHTTPServer):
    def server_activate(self): self.socket.close()
    def serve_forever(self, poll_interval=.2):
        while not self.worker.stop.wait(poll_interval): pass
    def shutdown(self): self.worker.stop.set()
bridge.ThreadingHTTPServer = ClosedTCPServer
bridge.environment_status = lambda detailed=False: {'ready':True,'compatible':True,'python':sys.version.split()[0]}
bridge._protocol_output = sys.stdout
sys.stdout = sys.stderr
bridge.serve(json.loads(sys.stdin.readline()))
`);
    const options={sourceDirectory:source,workingDirectory:path.join(root,"work"),pythonExecutable:process.platform==="win32"?"python":"python3",mediaDirectories:[],
      settings:{proxy:"",paused:true},netdisk:async()=>({ready:true}),saveSettings:(value:unknown)=>{settings.push(value);},log:(line:string)=>logs.push(line)};
    await runtime.start(options);
    assert.equal(runtime.status().transport,"stdio");
    const port=Number(logs.find(line=>line.includes("授权回调端口="))?.match(/授权回调端口=(\d+)/)?.[1]);
    assert.ok(port>0);
    await assert.rejects(new Promise((resolve,reject)=>{
      const socket=createConnection({host:"127.0.0.1",port});
      socket.once("connect",()=>{socket.destroy();resolve("unexpectedly connected");});
      socket.once("error",reject);
    }),/ECONNREFUSED/);
    const created=await Promise.all(["温暖漫剧场","频道二","频道三"].map(name=>runtime.request<{id:string}>("/api/accounts",{name})));
    const accounts=await runtime.request<{accounts:{id:string;name:string}[]}>("/api/accounts");
    for(const account of created)assert.ok(accounts.accounts.some(row=>row.id===account.id));
    await assert.rejects(runtime.request("/api/accounts",{name:"温暖漫剧场"}),/账号名称已存在/);
    await runtime.request(`/api/accounts/${created[1].id}`,{name:"频道二（已修改）"});
    assert.ok((await runtime.request<{accounts:{name:string}[]}>("/api/accounts")).accounts.some(row=>row.name==="频道二（已修改）"));
    await runtime.request("/api/settings",{proxy:"http://127.0.0.1:7897",paused:true});
    assert.equal(settings.length,1);
    assert.equal((await runtime.request<{netdisk:{connected:boolean}}>("/api/status")).netdisk.connected,true);
    const task=await runtime.request<{id:string}>("/api/tasks",{resourceName:"管道操作测试",shareText:"https://pan.baidu.com/s/test",mode:"mute",noUpload:true});
    for(const [action,status] of [["pause","paused"],["resume","queued"],["cancel","cancelled"],["retry","queued"],["delete","deleted"]]){
      assert.equal((await runtime.request<{status:string}>(`/api/tasks/${task.id}/${action}`,{})).status,status);
    }
    assert.equal((await runtime.request<{tasks:unknown[]}>("/api/tasks")).tasks.length,0);
    await runtime.stop();await runtime.start(options);
    assert.equal((await runtime.request<{accounts:unknown[]}>("/api/accounts")).accounts.length,accounts.accounts.length);
  }finally{await runtime.stop();await rm(root,{recursive:true,force:true});}
});
