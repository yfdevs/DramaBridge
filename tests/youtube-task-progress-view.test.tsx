import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {YoutubeTaskStatus} from "../src/pages/youtube-drama/task-status";
import {YoutubeTaskProgress} from "../src/pages/youtube-drama/task-progress";
import type {YoutubeTask} from "../src/platforms/youtube-drama/service";
Object.assign(globalThis,{React});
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
