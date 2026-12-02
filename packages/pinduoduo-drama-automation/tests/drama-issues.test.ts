import assert from "node:assert/strict";
import test from "node:test";
import { topicIssueVideos, scanPinduoduoReviewedDramaIssues } from "../src/repair/drama-issues.js";
import type { Page } from "playwright";

const topic={id:"923202090295",title:"一碗面，十八年",episodes:71,auditStatus:1};
const feed=(id:string,status:number,reason?:string)=>({feed_id:id,desc:"标题不包含集数",status,reject_tip:reason,publish_time:1796025598136});
const detail=(status:number)=>({success:true,result:{topic_id:topic.id,topic_title:topic.title,status:1,short_play_audit_status:status,feeds_count:3,feed_list:[feed("7059628173046370925",1),feed("7059628173247364314",3,"不良导向"),feed("7059628173574034387",1)]}});
test("approved dramas still yield invalid episodes and use detail ordering, not title guesses",()=>{
 const issues=topicIssueVideos(detail(1),topic,"7735796497358","明星说");
 assert.equal(issues.length,1);assert.equal(issues[0]?.episodeNumber,2);assert.equal(issues[0]?.dramaAuditStatus,"审核通过");assert.equal(issues[0]?.memo,"不良导向");assert.equal(issues[0]?.videoStatus,"已失效");
 assert.equal(topicIssueVideos(detail(4),{...topic,auditStatus:2},"7735796497358","明星说")[0]?.dramaAuditStatus,"审核未通过");
 for(const status of [0,3,99])assert.deepEqual(topicIssueVideos(detail(1),{...topic,auditStatus:status},"7735796497358","明星说"),[]);
});
test("refuses mismatched dramas, truncated details, duplicate and lossy numeric feed IDs",()=>{
 assert.throws(()=>topicIssueVideos(detail(1),{...topic,id:"1"},"1","主体"),/不匹配/);
 const missing=detail(1);missing.result.feeds_count=4;assert.throws(()=>topicIssueVideos(missing,topic,"1","主体"),/不完整/);
 const duplicate=detail(1);duplicate.result.feed_list[1]!.feed_id=duplicate.result.feed_list[0]!.feed_id;assert.throws(()=>topicIssueVideos(duplicate,topic,"1","主体"),/重复/);
 const lossy=detail(1);(lossy.result.feed_list[0] as unknown as {feed_id:number}).feed_id=7059628173046370925;assert.throws(()=>topicIssueVideos(lossy,topic,"1","主体"));
});
test("API scan fetches details only for approved and rejected dramas, never mutates the site",async()=>{
 const calls:{url:string;body:Record<string,unknown>}[]=[];const videos:unknown[]=[];
 const page={evaluate:async(_fn:unknown,{endpoint,body}:{endpoint:string;body:Record<string,unknown>})=>{
  calls.push({url:endpoint,body});
  if(endpoint.endsWith('/list'))return{status:200,body:{success:true,result:{has_more:false,total_count:4,topic_list:[0,1,2,3].map(status=>({topic_id:String(status+10),title:topic.title,status,plan_count:71}))}}};
  return{status:200,body:{...detail(body.topic_id==='11'?1:2),result:{...detail(body.topic_id==='11'?1:2).result,topic_id:body.topic_id}}};
 }} as unknown as Page;
 await scanPinduoduoReviewedDramaIssues(page,{uid:"7735796497358",name:"草莓漫剧"},"明星说",{startPage:1,maxPages:1,signal:new AbortController().signal,onProgress(){},onPage:async v=>{videos.push(...v)}});
 assert.deepEqual(calls.map(c=>c.url),['/mms/gaia/topic/list','/mms/gaia/topic/query/detail','/mms/gaia/topic/query/detail']);
 assert.deepEqual(calls.slice(1).map(c=>c.body.topic_id),['11','12']);assert.equal(videos.length,2);
});
