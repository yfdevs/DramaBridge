import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {YoutubeTaskStatus} from "../src/pages/youtube-drama/task-status";
import {YoutubeTaskProgress} from "../src/pages/youtube-drama/task-progress";
import {YoutubeWebTaskProgress} from "../src/pages/youtube-drama/web-task-progress";
import {youtubeOverallProgress, youtubeRetryLabel} from "../src/pages/youtube-drama/task-progress-data";
import type {YoutubeTask} from "../src/platforms/youtube-drama/service";
Object.assign(globalThis,{React});
test("a netdisk status retry keeps the last progress visible without restarting the task", () => {
  const task = {
    status:"downloading", payload:{resourceName:"剧集",mode:"episodes"},
    progress:{stage:"downloading",percent:42,message:"网盘进度暂不可用，10 秒后重查（3/5）"},
  } as YoutubeTask;
  for (const view of [<YoutubeTaskProgress task={task} compact />, <YoutubeWebTaskProgress task={task} />,
    <YoutubeTaskProgress task={task} />]) {
    const html = renderToStaticMarkup(view);
    assert.ok(html.includes(task.progress!.message!));
    assert.doesNotMatch(html,/处理失败|重新下载素材/);
  }
});
test("desktop and web show a scheduled retry ahead of episode progress without marking a failure", () => {
  const task = {
    status: "queued", payload: {resourceName: "test", mode: "episodes"},
    auto_retry_count: 2, retry_at: new Date(Date.now() + 10_000).toISOString(),
    result: {episodeCount: 3, completedEpisodes: 1},
    progress: {stage: "waiting_retry", retryStage: "uploading", retryLimit: 5, message: "网络请求未完成"},
  } as YoutubeTask;
  const due = Date.parse(task.retry_at!);
  assert.equal(youtubeRetryLabel(task, due - 10_000), "自动重试 2/5 · 10 秒后");
  assert.equal(youtubeRetryLabel(task, due), "自动重试 2/5 · 排队中");
  assert.equal(youtubeOverallProgress(task).done, 2);
  for (const view of [<YoutubeTaskProgress task={task} compact />, <YoutubeWebTaskProgress task={task} />,
    <YoutubeTaskProgress task={task} />]) {
    const html = renderToStaticMarkup(view);
    assert.match(html, /自动重试 2\/5/);
    assert.match(html, /网络请求未完成/);
    assert.doesNotMatch(html, /处理失败/);
  }
  for (const status of ["cancelled", "paused", "failed", "completed"]) {
    assert.equal(youtubeRetryLabel({...task, status}), "");
  }
  const stopped = renderToStaticMarkup(<YoutubeTaskProgress task={task} compact running={false} />);
  assert.match(stopped, /启动服务后继续/);
  assert.doesNotMatch(stopped, /秒后/);
});
test("download keeps its track visible while waiting and only confirmed steps are green",()=>{
  const task={status:"downloading",payload:{resourceName:"test",mode:"episodes"},progress:{stage:"downloading",downloadAttempt:2}} as YoutubeTask;
  const detailed=renderToStaticMarkup(<YoutubeTaskProgress task={task} />);
  assert.match(detailed,/role="progressbar"/);
  assert.match(detailed,/等待进度数据/);
  assert.match(detailed,/重新下载素材/);
  assert.doesNotMatch(detailed,/aria-valuenow="100"/);
  const compact=renderToStaticMarkup(<YoutubeTaskProgress task={{...task,progress:{stage:"downloading",percent:100}}} compact />);
  assert.deepEqual([...compact.matchAll(/data-state="(.*?)"/g)].map(match=>match[1]),["complete","active","pending"]);
  assert.match(compact,/bg-blue-600/);
});
test("stopped service displays cached active tasks as waiting to start without a running animation",()=>{
  const task={status:"processing",payload:{resourceName:"test",mode:"merge"},progress:{stage:"separating",percent:30}} as YoutubeTask;
  const status=renderToStaticMarkup(<YoutubeTaskStatus status={task.status} running={false} />);
  assert.match(status,/待启动/);assert.doesNotMatch(status,/处理中/);
  const progress=renderToStaticMarkup(<YoutubeTaskProgress task={task} compact running={false} />);
  assert.match(progress,/启动服务后继续/);assert.match(progress,/上次记录的总进度/);assert.doesNotMatch(progress,/motion-safe:shimmer/);
  assert.match(renderToStaticMarkup(<YoutubeTaskStatus status="completed" running={false} />),/已完成/);
  assert.match(renderToStaticMarkup(<YoutubeTaskStatus status="failed" running={false} />),/失败/);
});
