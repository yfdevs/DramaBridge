import assert from "node:assert/strict";
import test from "node:test";
import {
  youtubeTaskStage,
  youtubeTaskElapsed,
  youtubeTaskPercent,
  youtubeOverallProgress,
  youtubeBytes,
  youtubeSpeed,
} from "../src/pages/youtube-drama/task-progress-data";
import type { YoutubeTask } from "../src/platforms/youtube-drama/service";

test("working time adds completed stages and freezes during queues, pause, and service downtime", t => {
  t.mock.method(Date, "now", () => 120_000);
  const task = {status:"uploading", updated:new Date(115_000).toISOString(),
    timings:{stages:Object.fromEntries(Object.entries({queued:900,waiting:30,waiting_download:65,waiting_resources:100,waiting_upload:75,downloading:20,separating:50})
      .map(([stage,elapsedSeconds])=>[stage,{elapsedSeconds,runs:1}])),
      active:{stage:"uploading",startedAt:new Date(110_000).toISOString()}}} as YoutubeTask;
  assert.equal(youtubeTaskElapsed(task),80);
  assert.equal(youtubeTaskElapsed(task,false),75);
  for (const status of ["queued","waiting","paused","completed","failed"]) assert.equal(youtubeTaskElapsed({...task,status}),70);
});

test("a restarted download ignores percentages from a previous processing stage", () => {
  const task = {status:"downloading", payload:{mode:"episodes"}, progress:{stage:"preparing",percent:100}} as YoutubeTask;
  assert.equal(youtubeTaskStage(task), "downloading");
  assert.equal(youtubeTaskPercent(task), null);
  assert.equal(youtubeOverallProgress(task).done, 1);
  assert.equal(youtubeTaskStage({...task,status:"processing",progress:{stage:"downloading",percent:100}}), "waiting_resources");
});

test("overall progress counts real phases and keeps episode upload inside the processing phase",()=>{
  const base={payload:{resourceName:"test",mode:"episodes"},status:"processing",progress:{stage:"normalizing",percent:100},result:{episodeCount:10,completedEpisodes:2}} as YoutubeTask;
  const processing=youtubeOverallProgress(base);
  const uploading=youtubeOverallProgress({...base,status:"uploading",progress:{stage:"uploading",percent:100}});
  assert.equal(processing.done,2);assert.equal(processing.steps.length,3);
  assert.equal(processing.percent,uploading.percent,"a per-episode upload must not complete the whole upload phase");
  assert.ok(uploading.percent<100);
  assert.equal(youtubeOverallProgress({...base,status:"completed"}).percent,100);
  assert.equal(youtubeOverallProgress({...base,status:"queued"}).percent,0);
  const noUpload=youtubeOverallProgress({...base,payload:{...base.payload,noUpload:true}});
  assert.deepEqual(noUpload.steps,["下载素材","处理视频"]);
  assert.equal(youtubeOverallProgress({...base,payload:{...base.payload,mode:"merge"},status:"uploading",progress:{stage:"uploading"}}).done,3);
});

test("long separation progresses through subdivisions without completing the whole task",()=>{
 const base={payload:{resourceName:"test",mode:"merge"},status:"processing",progress:{stage:"separating",percent:20}} as YoutubeTask;
 const before=youtubeOverallProgress(base),after=youtubeOverallProgress({...base,progress:{stage:"separating",percent:80}});
 assert.equal(before.groups[2]?.parts.length,8);
 assert.ok(after.percent>before.percent);assert.ok(after.percent<100);assert.equal(after.done,before.done);
 assert.ok(after.groups[2]!.parts.filter(part=>part.fill===1).length>before.groups[2]!.parts.filter(part=>part.fill===1).length);
});

test("download progress prefers native byte totals over an old cached percentage", () => {
  const task = {
    status: "downloading",
    progress: {
      stage: "downloading",
      percent: 4,
      transferredBytes: 1911338651,
      totalBytes: 4768412310,
    },
  } as YoutubeTask;
  assert.equal(youtubeTaskPercent(task)?.toFixed(1), "40.1");
  assert.equal(
    youtubeTaskPercent({ ...task, progress: { ...task.progress, transferredBytes: 0 } }),
    0,
  );
  assert.equal(youtubeTaskPercent({ ...task, progress: { stage: "downloading" } }), null);
  assert.equal(youtubeTaskPercent({ ...task, progress: { ...task.progress, totalBytes: 0 } }), 4);
  assert.equal(
    youtubeTaskPercent({ ...task, progress: { ...task.progress, totalBytes: Infinity } }),
    4,
  );
  assert.equal(youtubeTaskPercent({ ...task, status: "completed" }), 100);
});

test("pipeline percentages remain stage-specific and native speed has readable units", () => {
  const task = {
    status: "processing",
    progress: { stage: "separating", percent: 62.5, transferredBytes: 100, totalBytes: 100 },
  } as YoutubeTask;
  assert.equal(youtubeTaskPercent(task), 62.5);
  assert.equal(youtubeTaskPercent({ ...task, progress: { percent: NaN } }), null);
  assert.equal(youtubeSpeed("6140023"), "5.86 MB/s");
  assert.equal(youtubeSpeed("2.1 × 实时"), "2.1 × 实时");
  assert.equal(youtubeBytes(0), "0 B");
});
