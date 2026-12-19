import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { runToolProcess } from "@dramabridge/drama-script-ai";
import { commonContentSafetyInstructions } from "@dramabridge/platform-prompts";
import { reviewPinduoduoDramaVideo, renderPinduoduoReviewPrompt, validateReviewUrl } from "../src/video-review/index.js";
import { downloadReviewVideo } from "../src/video-review/download.js";

test("video downloads validate redirects and reject oversized content before writing", async () => {
  assert.throws(()=>validateReviewUrl("file:///secret"),/HTTP/);
  assert.throws(()=>validateReviewUrl("https://user:pass@example.test/a"),/账号/);
  await assert.rejects(downloadReviewVideo("https://example.test/video","unused",AbortSignal.timeout(3000),async()=>new Response("x",{headers:{"content-length":String(513*1024*1024)}})),/512MB/);
  await assert.rejects(downloadReviewVideo("https://example.test/video","unused",AbortSignal.timeout(3000),async()=>new Response(null,{status:302,headers:{location:"file:///private"}})),/HTTP/);
});

test("a long transfer keeps verified bytes through more than three disconnections", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pdd-progress-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, "verified.mp4");
  const part = 128 * 1024;
  const bytes = Buffer.concat(Array.from({ length: 7 }, (_, i) => Buffer.alloc(part, i)));
  const etag = '"stable"';
  const offsets: number[] = [];
  const received = await downloadReviewVideo(
    "https://example.test/movie", dest, AbortSignal.timeout(5000),
    async () => new Response(bytes.subarray(0, part), {
      headers: { etag, "content-length": String(bytes.length) },
    }),
    {
      progress() {},
      resume: async (offset, value) => {
        offsets.push(offset);
        assert.equal(value, etag);
        return new Response(bytes.subarray(offset, offset + part), {
          status: 206,
          headers: {
            etag,
            "content-length": String(bytes.length - offset),
            "content-range": "bytes " + offset + "-" + (bytes.length - 1) + "/" + bytes.length,
          },
        });
      },
    },
  );
  assert.equal(received, bytes.length);
  assert.deepEqual(offsets, [1, 2, 3, 4, 5, 6].map((i) => i * part));
  assert.deepEqual(await readFile(dest), bytes);
});

test("repeated tiny transfers cannot create an endless range loop", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pdd-limited-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, "partial.mp4");
  const etag = '"v1"';
  let calls = 0;
  await assert.rejects(downloadReviewVideo(
    "https://example.test/movie", dest, AbortSignal.timeout(3000),
    async () => new Response("a", { headers: { etag, "content-length": "99" } }),
    {
      progress() {},
      resume: async (offset) => {
        calls++;
        return new Response("b", {
          status: 206, headers: { etag, "content-range": "bytes " + offset + "-98/99" },
        });
      },
    },
  ), /不完整/);
  assert.equal(calls, 2);
  await assert.rejects(readFile(dest), { code: "ENOENT" });
});

test("a dated range needs a stable modification timestamp and no weak ETag", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pdd-date-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const destination = path.join(dir, "copy.mp4");
  const modified = "Tue, 15 Dec 2026 11:00:00 GMT";
  const date = "Tue, 15 Dec 2026 11:01:00 GMT";
  let requests = 0;
  const download = (extra: Record<string, string>) => downloadReviewVideo(
    "https://example.test/movie", destination, AbortSignal.timeout(3000),
    async () => new Response("abc", { headers: { "content-length": "6", "last-modified": modified, date, ...extra } }),
    {
      progress() {},
      resume: async (offset, value) => {
        requests++;
        assert.equal(offset, 3);
        assert.equal(value, modified);
        return new Response("def", {
          status: 206, headers: { "last-modified": modified, "content-range": "bytes 3-5/6" },
        });
      },
    },
  );
  await assert.rejects(download({ date: modified }), /不完整/);
  await assert.rejects(download({ etag: 'W/"weak"' }), /不完整/);
  assert.equal(requests, 0);
  assert.equal(await download({}), 6);
  assert.equal(requests, 1);
  assert.equal(await readFile(destination, "utf8"), "abcdef");
});

test("a partial transfer never appends a changed, overlapping or full replacement", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pdd-range-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, "result.mp4");
  const etag = '"v1"';
  for (const [status, version, range] of [
    [200, etag, "bytes 3-5/6"],
    [206, '"v2"', "bytes 3-5/6"],
    [206, etag, "bytes 2-5/6"],
    [206, etag, "bytes 3-5/7"],
  ] as const) {
    await assert.rejects(downloadReviewVideo(
      "https://example.test/movie", dest, AbortSignal.timeout(3000),
      async () => new Response("abc", { headers: { etag, "content-length": "6" } }),
      {
        progress() {},
        resume: async (offset, expected) => {
          assert.equal(offset, 3);
          assert.equal(expected, etag);
          return new Response("def", { status, headers: { etag: version, "content-range": range } });
        },
      },
    ), /续传位置/);
    await assert.rejects(readFile(dest), { code: "ENOENT" });
  }
});

test("templates accept caller content and explicit missing-audio coverage",()=>{
  const prompt=renderPinduoduoReviewPrompt("请分析 {{video_url}}",{url:"https://example.test/video",metadata:"取样4帧",transcript:"",observations:"蓝色画面"});
  assert.match(prompt,/https:\/\/example.test\/video/);assert.match(prompt,/音频未完成检查/);assert.match(prompt,/蓝色画面/);
});

test("real FFmpeg video preparation integrates vision, caller templates, tools and saved evidence", async () => {
  const root = await mkdtemp(path.join(tmpdir(),"drama-review-test-"));
  const video = path.join(root,"fixture.mp4");
  const generated=await runToolProcess(resolveFfmpegExecutablePath(),["-hide_banner","-loglevel","error","-f","lavfi","-i","color=c=blue:s=160x280:d=2","-c:v","libx264","-pix_fmt","yuv420p",video],{cwd:root});
  assert.equal(generated.exitCode,0);
  const bytes=await readFile(video);
  const server=createServer((_request,response)=>{response.setHeader("content-type","video/mp4");response.end(bytes);});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const address=server.address();assert.ok(address&&typeof address!=="string");
  let vision=0,final=0;const steps:string[]=[];
  const fetch:typeof globalThis.fetch=async(_input,init)=>{
    const body=JSON.parse(String(init?.body));
    const isFinal=body.tools?.length>0;
    if(isFinal){final++;assert.match(JSON.stringify(body.messages),/自定义分析重点/);assert.ok(body.tools.some((tool:{function:{name:string}})=>tool.function.name==="Bash"));assert.ok(body.tools.some((tool:{function:{name:string}})=>tool.function.name==="AudioTranscribe"));}
    else{vision++;assert.ok(body.messages.at(-1).content.some((part:{type:string})=>part.type==="image_url"));}
    return new Response(`data: ${JSON.stringify({id:"test",object:"chat.completion.chunk",model:"test",choices:[{index:0,delta:{role:"assistant",content:isFinal?"# 分析报告\n本次取样未发现明显风险。" : JSON.stringify(body.messages).includes("独立阅读原片帧") ? JSON.stringify([{seconds:0.5,caption:"",visual:"蓝色画面"},{seconds:1,caption:"",visual:""},{seconds:1.7,caption:"",visual:""}]) : "0–2秒：蓝色画面。"},finish_reason:"stop"}]})}\n\ndata: [DONE]\n\n`,{headers:{"content-type":"text/event-stream"}});
  };
  try{
    const result=await reviewPinduoduoDramaVideo({url:`http://127.0.0.1:${address.port}/video.mp4`,promptTemplate:"自定义分析重点"},{outputRoot:path.join(root,"results"),ai:{model:"test",baseUrl:"https://example.test/v1",fetch},onStep:step=>steps.push(`${step.id}:${step.status}`)});
    assert.equal(vision,2);assert.equal(final,1);assert.equal(result.sampleCount,4);assert.equal(result.audioReviewed,false);assert.ok(result.warnings.some(warning=>/音频未完成/.test(warning)));assert.match(result.evidence[0]!.thumbnail,/^data:image\/jpeg;base64,/);assert.match(await readFile(result.reportPath,"utf8"),/分析报告/);assert.ok(steps.includes("report:completed"));assert.deepEqual(await readFile(video),bytes);
    const rule = "【画面拼接】检查结尾转场，同时记录其他发现";
    const requests: string[] = [];
    const work = path.join(root, "改剧资产", "测试剧", "第1集", "第01次分析", "过程文件");
    const repair = await reviewPinduoduoDramaVideo({ url: "", instructions: rule, promptTemplate: "按起止时间给出修改建议" }, {
      outputRoot: work, dedicatedOutput: true, localVideo: video, evidenceOnly: true,
      transcribe: async () => "00:00:00,000 --> 00:00:01,000\n测试对白",
      ai: { model: "test", baseUrl: "https://example.test/v1", fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        requests.push(JSON.stringify(body.messages));
        assert.match(requests.at(-1)!, /检查结尾转场/);
        assert.equal(body.tools?.length ?? 0, 0);
        const messages = requests.at(-1)!;
        let content = "样本为蓝色画面";
        if (messages.includes("独立阅读原片帧")) {
          content = JSON.stringify([0.5, 1, 1.5, 1.7].map(seconds => ({
            seconds, caption: "", visual: seconds === 0.5 ? "蓝色画面" : "",
          })));
        } else if (messages.includes("短剧复核员")) {
          content = JSON.stringify({ findings: [{
            status: "confirmed", type: "字幕与声音", startSeconds: 0, endSeconds: 1,
            evidence: "样本为蓝色画面", action: "回放对照声音", requiresAudio: true,
          }] });
        } else if (messages.includes("短剧台词检查员")) {
          content = JSON.stringify({ findings: [] });
        } else if (messages.includes("独立中文字幕校对员")) {
          content = JSON.stringify({ issues: [] });
        }
        const chunk = { id: "test", object: "chat.completion.chunk", model: "test", choices: [{
          index: 0, delta: { role: "assistant", content }, finish_reason: requests.length === 1 ? "length" : "stop",
        }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      } },
    });
    assert.equal(repair.directory, work);
    assert.match(repair.report, /#replay\/analysis-[0-9a-f]{24}\//);
    const trace = await readFile(path.join(repair.directory, "执行日志.txt"), "utf8");
    assert.match(trace, /模型提示词/);
    assert.ok(trace.includes(rule));
    assert.match(trace, /模型回复/);
    assert.doesNotMatch(trace, /data:image/);
    assert.equal(requests.length, 6);
    assert.match(requests[4]!, /短剧台词检查员/);
    assert.match(requests[5]!, /独立中文字幕校对员/);
    assert.match(requests[1]!, /150 字/);
    assert.match(requests[3]!, /00:00:01,000/);
    assert.equal(repair.warnings.filter(w => w.includes("原帧复核未完成")).length,0);
    assert.equal(await readFile(path.join(repair.directory, "本次分析规则.txt"), "utf8"), commonContentSafetyInstructions + "\n" + rule);
    assert.match(await readFile(repair.reportPath, "utf8"), /需要回放确认/);
    const structured = JSON.parse(await readFile(path.join(repair.directory, "repair-report.json"), "utf8"));
    assert.equal(structured.schemaVersion, 2);
    assert.deepEqual(structured.toolPlan, [{ finding: 1, tool: "RequestReview", start: 0, end: 1, instruction: "回放对照声音" }]);
    assert.equal(structured.confirmed, 0);
    assert.equal(structured.findings[0].status, "review");
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
});
