import assert from "node:assert/strict";
import {test} from "node:test";
import type {ChildProcessWithoutNullStreams} from "node:child_process";
import {YoutubeStdioApi} from "../src/stdio-api.js";

function endpoint(){
  const sent:Record<string,unknown>[]=[];
  const child={stdin:{writable:true,write:(line:string,done:(error?:Error)=>void)=>{sent.push(JSON.parse(line));done();return true;}}} as unknown as ChildProcessWithoutNullStreams;
  return {child,sent};
}

test("pipe API correlates concurrent responses even when they return out of order",async()=>{
  const api=new YoutubeStdioApi();const {child,sent}=endpoint();api.attach(child);
  const first=api.request("/api/accounts",{name:"温暖漫剧场"});
  const second=api.request("/api/tasks");
  assert.equal(sent[0].method,"POST");assert.deepEqual(sent[0].body,{name:"温暖漫剧场"});
  api.receive(child,{kind:"api-result",id:sent[1].id,status:200,value:{tasks:[]}});
  api.receive(child,{kind:"api-result",id:sent[0].id,status:201,value:{id:"account"}});
  assert.deepEqual(await first,{id:"account"});assert.deepEqual(await second,{tasks:[]});
});

test("restarted pipes reject unfinished writes and never replay them or accept stale replies",async()=>{
  const api=new YoutubeStdioApi();const old=endpoint();api.attach(old.child);
  const writing=api.request("/api/accounts",{name:"test"});
  const rejected=assert.rejects(writing,/核对上次操作结果/);
  const next=endpoint();api.attach(next.child);await rejected;
  assert.equal(next.sent.length,0);
  assert.equal(api.receive(old.child,{kind:"api-result",id:old.sent[0].id,status:201,value:{}}),true);
  const pending=api.request("/api/accounts");
  api.receive(next.child,{kind:"api-result",id:next.sent[0].id,status:503,value:{error:"任务数据库暂时不可用：database is locked"}});
  await assert.rejects(pending,/database is locked/);
});

test("a lost write acknowledgement remains unconfirmed and is not automatically submitted again",async()=>{
  const api=new YoutubeStdioApi();const {child,sent}=endpoint();api.attach(child);
  await assert.rejects(api.request("/api/accounts",{name:"test"},25),/操作结果尚未确认/);
  assert.equal(sent.length,1);
  api.detach(child,"服务已停止");
  await assert.rejects(api.request("/api/accounts"),/管道未连接/);
});
