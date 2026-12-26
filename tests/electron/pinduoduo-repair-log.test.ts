import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { configurePlatformLogViewer, subscribePlatformLogs } from "../../electron/platform-logs";
import { setTimeout as delay } from "node:timers/promises";
import { dailyLogFile } from "@dramabridge/file-utils";
import { RepairLog } from "../../electron/platforms/pinduoduo-drama/repair-log";

test("platform real-time viewer receives repair snapshot and live append", {timeout:10000}, async t => {
  const platformDir = mkdtempSync(join(tmpdir(), "repair-live-"));
  const dir = join(platformDir, "repair");
  const log = new RepairLog(() => ({ dir, platformDir, days: 3 }), () => {});
  configurePlatformLogViewer(() => platformDir);
  log.write("改剧巡检", { count: 5 });
  const file = dailyLogFile(platformDir);
  for (let i = 0; i < 100; i++) {
    if (readdirSync(platformDir).some(name => name.endsWith(".json")) &&
        readFileSync(file, "utf8").includes("改剧巡检")) break;
    await delay(20);
  }
  const events: string[] = [];
  const stop = subscribePlatformLogs("pinduoduo-drama", event => {
    if (event.type === "snapshot" || event.type === "append") {
      for (const entry of event.entries) events.push([event.type, entry.platform, entry.scope, entry.level, entry.message].join("/"));
    }
  });
  t.after(async () => {
    stop();
    await delay(100);
    rmSync(platformDir, { recursive: true, force: true, maxRetries: 3 });
  });
  for (let i = 0; i < 100 && !events.length; i++) await delay(20);
  assert.deepEqual(events, ["snapshot/pinduoduo-drama/改剧/info/改剧巡检"]);
  log.write("空剧集序核对", { missing: [33], title: "车间里的向阳人生", note: "token=private" }, "warn");
  for (let i = 0; i < 100 && events.length < 2; i++) await delay(30);
  assert.match(events[1]!, /^append\/pinduoduo-drama\/改剧\/warn\/空剧集序核对 · 车间里的向阳人生 · 缺集 33/);
  assert.doesNotMatch(readFileSync(file, "utf8"), /private/);
});

test("separate concurrent repair traces and redact credentials on disk", async t => {
  const dir = mkdtempSync(join(tmpdir(),"repair-log-"));
  t.after(() => rmSync(dir,{ recursive:true, force:true }));
  const log = new RepairLog(() => ({ dir, days: 3 }), () => {});
  await Promise.all(["1","2"].map(topic => log.run("MCP", { topic, action:"get", accountKey:"a".repeat(64), token:"private" }, async () => {
    await new Promise(resolve=>setTimeout(resolve, 3));
    log.write("读取绑定候选", { page:2, expected:80, reported:80, title:"车间里的向阳人生", cookie:"private", raw:{ key:"private" } });
    return { matched:99, missing:[33], note:"13912345678 https://example.com/private?x=secret" };
  })));
  await assert.rejects(log.run("后台",{action:"upload"},async()=>{throw Error("提交失败 Authorization: Bearer private");}),/提交失败/);
  const file = join(dir, readdirSync(dir)[0]!);
  assert.doesNotMatch(readFileSync(file,"utf8"), /private|secret|13912345678|a{64}/);
  appendFileSync(file,"{");
  const {rows} = await log.recent({query:"向阳人生"});
  assert.equal(rows.length,2);
  assert.equal(rows[0].reported,80);
  assert.notEqual(rows[0].trace, rows[1].trace);
  const events = (await log.recent({query:rows[0].trace})).rows;
  assert.equal(events.length,3);
  assert.ok(events.every(row=>row.topic===rows[0].topic));
  assert.deepEqual(events[0].missing,[33]);
  assert.equal((await log.recent({level:"error"})).rows.length,1);
  assert.equal((await log.recent({limit:2})).rows.length,2);
});

test("rotate and expire only repair logs; failing diagnostics do not alter task outcomes",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"repair-log-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,"repair-2000-01-01-00001.jsonl"),"old");
  writeFileSync(join(dir,"history.jsonl"),"keep");
  const log = new RepairLog(()=>({dir,days:1}),()=>{},1);
  log.write("a");
  log.write("b");
  assert.equal(readdirSync(dir).length,3);
  assert.deepEqual((await log.recent({})).rows.map(row=>row.event),["b","a"]);
  assert.equal(readFileSync(join(dir,"history.jsonl"),"utf8"),"keep");
  const broken = new RepairLog(()=>{throw Error("no dir");},()=>{throw Error("no logger");});
  assert.deepEqual(await broken.run("后台",{},async()=>({ok:true})),{ok:true});
  await assert.rejects(broken.run("后台",{},async()=>{throw Error("original");}),/original/);
});
