import assert from "node:assert/strict";
import test from "node:test";
import { topicIssueVideos, scanPinduoduoReviewedDramaIssues } from "../src/repair/drama-issues.js";
import type { Page } from "playwright";

const topic={id:"923202090295",title:"一碗面，十八年",episodes:71,auditStatus:1};
const feed=(id:string,status:number,reason?:string)=>({feed_id:id,desc:"标题不包含集数",status,reject_tip:reason,publish_time:1796025598136});
const detail=(status:number)=>({success:true,result:{topic_id:topic.id,topic_title:topic.title,status:1,short_play_audit_status:status,feeds_count:3,feed_list:[feed("7059628173046370925",1),feed("7059628173247364314",3,"不良导向"),feed("7059628173574034387",1)]}});
test("approved dramas still yield invalid episodes without guessing a number from the list index",()=>{
 const issues=topicIssueVideos(detail(1),topic,"7735796497358","明星说");
 assert.equal(issues.length,1);assert.equal(issues[0]?.episodeNumber,undefined);assert.equal(issues[0]?.dramaAuditStatus,"审核通过");assert.equal(issues[0]?.memo,"不良导向");assert.equal(issues[0]?.videoStatus,"已失效");
 const named = detail(1); named.result.feed_list[1]!.desc = topic.title + "-第50集.";
 assert.equal(topicIssueVideos(named, topic, "1", "主体")[0]?.episodeNumber, 50);
 assert.equal(topicIssueVideos(detail(4),{...topic,auditStatus:2},"7735796497358","明星说")[0]?.dramaAuditStatus,"审核未通过");
 for(const status of [0,3,99])assert.equal(topicIssueVideos(detail(1),{...topic,auditStatus:status},"7735796497358","明星说")[0]?.dramaAuditStatus,"未核实");
});
test("refuses mismatched dramas, truncated details, duplicate and lossy numeric feed IDs",()=>{
 assert.throws(()=>topicIssueVideos(detail(1),{...topic,id:"1"},"1","主体"),/不匹配/);
 const missing=detail(1);missing.result.feeds_count=4;assert.throws(()=>topicIssueVideos(missing,topic,"1","主体"),/不完整/);
 const duplicate=detail(1);duplicate.result.feed_list[1]!.feed_id=duplicate.result.feed_list[0]!.feed_id;assert.throws(()=>topicIssueVideos(duplicate,topic,"1","主体"),/重复/);
 const lossy=detail(1);(lossy.result.feed_list[0] as unknown as {feed_id:number}).feed_id=Number("7059628173046370925");assert.throws(()=>topicIssueVideos(lossy,topic,"1","主体"));
});
test("finishes each drama before the next detail, covers both catalogs and skips duplicate dramas", async () => {
 const order: string[] = [];
 const reply = async (endpoint:string,body:Record<string,unknown>) => {
   if (endpoint.endsWith("/list")) {
     order.push(`tab-${String(body.tab_type)}`);
     assert.deepEqual(body.include_status, [0,3,1,2]);
     const states = body.tab_type === 1 ? [0,1,2,3] : [3,9];
     return {status:200,body:{success:true,result:{has_more:false,total_count:states.length,
       topic_list:states.map(status=>({topic_id:String(status+10),title:topic.title,status,plan_count:3}))}}};
   }
   const id = String(body.topic_id);
   order.push(`detail-${id}`);
   return {status:200,body:{success:true,result:{...detail(1).result,topic_id:id,
     feed_list:[feed(id+"0",1),feed(id+"1",3),feed(id+"2",1,"拒绝原因")]
       .map((f,i)=>({...f,desc:topic.title+"-第"+(i+1)+"集"}))}}};
 };
 const page = {
   url:()=>"https://mcn.pinduoduo.com/home/creator/manage?uid=123",
   evaluate:async (_:unknown, {endpoint,body}:{endpoint:string;body:Record<string,unknown>})=>{
     assert.equal(endpoint,"/mms/backbone/mcn/video/query");
     assert.equal(body.desc,topic.title);
     return {body:{success:true,result:{total:0,feeds:[]}}};
   },
   request:{post:async(url:string, options:{data:Record<string,unknown>})=>{
   const result=await reply(url,options.data);
   return {ok:()=>true,status:()=>200,json:async()=>result.body,dispose:async()=>{}};
 }}} as unknown as Page;
 const scan = (once: boolean) => scanPinduoduoReviewedDramaIssues(page,{uid:"123",name:"创作者"},"主体",{
   startPage:1,maxPages:20,signal:new AbortController().signal,onProgress(){},onPage:async()=>{},
 }, async video => { order.push(video.feedId); return once; });
 await scan(false);
 assert.deepEqual(order,["tab-1","detail-10","101","102","detail-11","111","112","detail-12","121","122",
   "detail-13","131","132","tab-0","detail-19","191","192","tab-1","tab-0"]);
 order.length=0;
 await scan(true);
 assert.deepEqual(order,["tab-1","detail-10","101"]);
});
