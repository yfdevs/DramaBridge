import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { uploadForm } from "./app/repair-upload-form.js";
import { checkMasterReceipts, masterPublication } from "../src/repair/missing-master.js";
import { emptyTopicPlan, missingOriginals } from "../src/repair/empty-topic.js";
import { runEpisodeInBrowser } from "../src/repair/episode-workflow.js";
import { appendEntry, episodeRecords, processRepairQueue, type Entry } from "../src/repair/episode-journal.js";

const title = "样本剧", topic = "48", uid = "27", accountKey = "a".repeat(64);
const old = "9011111111111111111", newer = "9011111111111111199";
const detail = { topic_id: topic, topic_title: title, status: 0, short_play_audit_status: 0, creator_type: 27,
  topic_cover: "cover", feeds_count: 0, feed_list: [], order: [], charge: 0, tips: "该短剧内视频数不足2条，暂未生效" };
const work = (n: number, feedId = String(1000+n)) => ({
  feedId, desc: title + " - 第" + n + "集", status: 300, publishTime: n === 11 && feedId === newer ? 2000 : 1000,
});
const rejected = { ...work(11,old), memo: "低质制作" };
const approved = Array.from({length:100}, (_,i) => i===10 ? work(11,newer) : work(i+1)).reverse();
const candidate = (w: ReturnType<typeof work>) => ({
  feed_id: w.feedId, desc: w.desc, forbidden: false, in_current_topic: false,
});
const picker = (works: typeof approved) => new Map(works.map(w=>[w.feedId, candidate(w)]));
const edit: Entry = { feedId: old, position: 11, desc: rejected.desc, newId: newer, time: 2000,
  title, stage: "approved", order: [], count: 100, unbound: true, auditStatus: 0, declaration: 1 };

test("100 candidate IDs, one old rejection and one new approval for 11 do not fill missing 33", () => {
  const good = approved.filter(w=>w.feedId !== "1033");
  const plan = emptyTopicPlan(detail,100,[],good,[rejected],picker([rejected,...good]));
  assert.equal(plan.matched,99);
  assert.deepEqual(plan.missing,[33]);
  assert.equal(plan.order,undefined);
  const full = emptyTopicPlan(detail,100,[edit],approved,[rejected],picker([rejected,...approved]));
  assert.equal(full.order?.[10],newer);
  assert.equal(full.order?.[32],"1033");
  assert.equal(full.order?.[99],"1100");
  assert.equal(full.order?.includes(old),false);
});

test("empty topic refuses ambiguous, occupied, mismatched or stale candidates", () => {
  const extra = work(7,"8007");
  const all = [...approved,extra];
  assert.throws(()=>emptyTopicPlan(detail,100,[],all,[rejected],picker(all)),/多条/);
  for (const changed of [{forbidden:true},{in_current_topic:true},{desc:"样本剧-44"}]) {
    const available = picker(approved);
    Object.assign(available.get("1033")!,changed);
    assert.throws(()=>emptyTopicPlan(detail,100,[],approved,[],available),/第 33 集/);
  }
  assert.throws(()=>emptyTopicPlan(detail,100,[],approved,[work(33)],picker(approved)),/拒审/);
  assert.throws(()=>emptyTopicPlan({...detail,order:["1"]},100,[],approved,[],picker(approved)),/不为空/);
  assert.deepEqual(emptyTopicPlan(detail,100,[{...edit,newId:"666"}],approved,[],picker(approved)).missing,[11]);
});

test("never upload an existing, pending, rejected or picker-only episode", () => {
  assert.deepEqual(missingOriginals(title,[11,31,32,33,34],[edit],[work(31),work(32)], [candidate(work(34))]), [33]);
  assert.throws(() => missingOriginals(title,[33],[],[{...work(33),title:work(34).desc}],[]),/不明确/);
});

test("interrupted master submission blocks repeats and a different approval cannot replace its receipt", async t => {
  const dir=await mkdtemp(join(tmpdir(),"pdd-master-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(join(dir,"missing-masters"));
  const pub=masterPublication({dir,title,count:100,positions:[33]},[{position:33,sha:"a".repeat(64)}],1);
  await pub.before();
  await assert.rejects(pub.before(),/EEXIST/);
  await assert.rejects(checkMasterReceipts(dir,title,100),/回执不明确/);
  await pub.accepted(["1033"]);
  await assert.rejects(checkMasterReceipts(dir,title,100,["wrong"]),/不一致/);
});

test("empty original is matched by exact approved IDs and the worker binds once after repair", {timeout:160000}, async t => {
  const root = await mkdtemp(join(tmpdir(),"pdd-empty-"));
  const browser = await chromium.launch({channel:"chromium",headless:true});
  t.after(async()=>{await browser.close(); await rm(root,{recursive:true,force:true});});
  const context = await browser.newContext();
  let published=0, downloads=0;
  let drift=false, fixed=false, missing=true, duplicate=false, submitted=0, bound:string[]=[];
  await context.route("**/*",async route=>{
    const request=route.request(), path=new URL(request.url()).pathname;
    if (path==="/home/creator/publish") return route.fulfill({contentType:"text/html",body:uploadForm(false,"").replace('uid: "123"', 'uid: "27"')});
    if (request.isNavigationRequest()) return route.fulfill({contentType:"text/html",body:path==="/home/management"
      ? '<script>fetch("/api/cafe/anchor/list_signed_anchors")</script>' : "<main></main>"});
    const ok=(result:unknown)=>route.fulfill({json:{success:true,result}});
    const body=request.postDataJSON() ?? {};
    if (path.endsWith("/video/publish")) {
      published++;
      assert.deepEqual(body.feeds.map((f:{desc:string})=>f.desc),[work(33).desc]);
      return ok({feedIds:["1033"]});
    }
    const good=approved.filter(w=>!missing||w.feedId!=="1033");
    const all=[rejected,...good];
    if (path.endsWith("list_signed_anchors")) return ok({model:[{anchor_uid:uid,anchor_name:"达人",upload_video:true,permit_operate:true}],page:1,page_size:10,total:1});
    if (path.endsWith("/topic/list")) {
      const topic_list=body.need_show_offline ? [] : [{topic_id:Number(topic),title,status:0,plan_count:100,feeds_count:bound.length,
        user_can_edit:true,cannot_publish_video_edit:false,charge:0,wait_online:false,reject_tips:"完结前无法参与短剧活动获取激励金，请尽快更新至完结"}];
      if (duplicate && topic_list.length) topic_list.push({...topic_list[0]!,topic_id:49});
      return ok({topic_list,has_more:false,total_count:topic_list.length});
    }
    if (path.endsWith("/topic/query/detail")) return ok({...detail,feeds_count:bound.length,
      feed_list:bound.map((feed_id,i)=>({feed_id,desc:work(i+1).desc,publish_time:1000,status:1}))});
    if (path.endsWith("/video/query")) {
      const works=body.status===1?good:body.status===3?[rejected]:body.status===0?all:[];
      return ok({total:works.length,feeds:works.slice((body.page-1)*body.pageSize,body.page*body.pageSize)});
    }
    if (path.endsWith("/topic/user_feed_list")) {
      assert.equal(body.topic_id,topic);
      assert.equal(body.desc,title);
      const start=Number(body.page_context??0);
      return ok({total_count:all.length-(fixed?0:start)+(drift&&start?1:0),has_more:start+20<all.length,page_context:String(start+20),
        feed_list:all.slice(start,start+20).map(candidate)});
    }
    if (path.endsWith("signed_contract/query")) return ok({shortPlayActivityVer:{version:"v1"}});
    if (path.endsWith("video_protocol/query")) return ok({map:{
      10001:{protocolId:51,protocolName:"规则",contentUrl:"https://example.com/1"},
      10002:{protocolId:52,protocolName:"承诺",contentUrl:"https://example.com/2"},
    }});
    if (path.endsWith("/topic/edit")) {
      assert.equal(body.topic_id,topic);
      assert.equal(body.anchor_uid,uid);
      bound=body.feed_ids;
      submitted++;
      return ok({});
    }
    return route.abort();
  });
  const run=(request:Parameters<typeof runEpisodeInBrowser>[2])=>runEpisodeInBrowser({context,release:async()=>{}},
    {accountKey,accountProfileName:"机构",config:{creatorName:"达人"},outputRoot:root,userDataDir:root,checkAccount:async()=>{}},request);
  const found=await run({action:"next",target:{title}});
  assert.equal(found.state,"skipped");
  assert.match(String(found.reason),/99\/100.*33/);
  assert.deepEqual((await run({action:"review_bindings",uid,topic,members:[]})).missing,[33]);
  drift=true;
  await assert.rejects(run({action:"review_bindings",uid,topic,members:[]}),/第 2 页数量异常/);
  drift=false;
  missing=false;
  duplicate=true;
  await assert.rejects(run({action:"review_bindings",uid,topic,members:[]}),/同名/);
  duplicate=false;
  fixed=true;
  const preview=await run({action:"review_bindings",uid,topic,members:[]});
  assert.deepEqual(preview.order,[...approved].reverse().map(w=>w.feedId));
  fixed=false;
  const bind={action:"replace_batch" as const,uid,topic,members:[],agreed:true as const,
    ids:[51,52] as [number,number],version:"v1",order:preview.order as string[]};
  await assert.rejects(run({...bind,order:[...bind.order].reverse()}),/集序不一致/);
  const dir=join(root,accountKey,uid,topic),journal=join(dir,"history.jsonl");
  await mkdir(dir,{recursive:true});
  await appendEntry(journal,edit);
  await assert.rejects(run({action:"review_bindings",uid,topic,members:[]}),/全部补传回执/);
  assert.equal(submitted,0);
  missing=true;
  const source = join(root,"source");
  await mkdir(source);
  const fill = () => runEpisodeInBrowser({context,release:async()=>{}},
    {accountKey,accountProfileName:"机构",config:{creatorName:"达人"},outputRoot:root,userDataDir:root,checkAccount:async()=>{},
      canFillMissing:()=>true,
      resolveFullDrama:async name=>{assert.equal(name,title);return {shareText:"fixture"};},
      ensureBaiduNetdiskResource:async data=>{
        downloads++;
        assert.deepEqual(data.episodeDownloadNumbers,[33]);
        assert.equal(data.downloadAssetMaterials,false);
        execFileSync(resolveFfmpegExecutablePath(),["-v","error","-f","lavfi","-i","color=size=1080x1920:rate=24:duration=31",
          "-f","lavfi","-i","anullsrc=r=44100:cl=stereo:d=31","-c:v","libx264","-preset","ultrafast","-b:v","7M",
          "-minrate","7M","-maxrate","7M","-bufsize","7M","-x264-params","nal-hrd=cbr","-c:a","aac",join(source,"33.mp4")],{windowsHide:true});
        return {localPath:source};
      }},
    {action:"review_bindings",uid,topic,members:[{feedId:old,position:11,newId:newer}]});
  assert.match(String((await fill()).note),/补传第 33 集/);
  assert.match(String((await fill()).note),/未重复提交/);
  assert.equal(downloads,1);
  assert.equal(published,1);
  assert.equal(submitted,0);
  missing=false;
  const drain=()=>processRepairQueue(root,command=>run(command as Parameters<typeof runEpisodeInBrowser>[2]),()=>false);
  await drain();
  const saved=(await episodeRecords(journal)).get(old)!;
  assert.equal(saved.stage,"replaced",saved.note);
  assert.equal(saved.insertedAt,10);
  assert.deepEqual(bound,[...approved].reverse().map(w=>w.feedId));
  await drain();
  assert.equal(submitted,1);
  // A different local installation with no repair history can bind an
  // already complete set. Lost readback must not lead to a second edit.
  const freshRoot=await mkdtemp(join(tmpdir(),"pdd-empty-existing-"));
  t.after(()=>rm(freshRoot,{recursive:true,force:true}));
  const submit=()=>runEpisodeInBrowser({context,release:async()=>{}},
    {accountKey,accountProfileName:"机构",config:{creatorName:"达人"},outputRoot:freshRoot,userDataDir:root,checkAccount:async()=>{}},bind);
  bound=[];
  assert.deepEqual((await submit()).order,bind.order);
  bound=[];
  await assert.rejects(submit(),/未重复提交/);
  assert.equal(submitted,2);
});
