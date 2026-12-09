import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { runToolProcess } from "@dramabridge/drama-script-ai";
import { resolveFfmpegExecutablePath, readVideoStreamMetadata } from "@dramabridge/media-assets";
import { writeRepairReport } from "../src/video-review/repair-report.js";
import { editRepairVideo, renderRepairOperations, type Operation } from "../src/repair/video-editor.js";

test("非整帧音视频切点统一帧网格，补字结束帧不多留一帧", async () => {
  const dir=await mkdtemp(path.join(tmpdir(),"pdd-caption-frame-test-"));
  try {
    const source=path.join(dir,"source.mp4");
    const made=await runToolProcess(resolveFfmpegExecutablePath(),["-v","error","-f","lavfi","-i","color=blue:s=320x240:r=25:d=3","-f","lavfi","-i","sine=frequency=440:duration=3","-c:v","libx264","-c:a","aac","-shortest",source],{cwd:dir});
    assert.equal(made.exitCode,0,made.stderr);
    const ops:Operation[]=[{name:"CutSegment",start:0.23,end:0.65},
      {name:"RestoreCaption",start:1,end:2.5,x:0.175,y:0,width:0.65,height:0.65,caption:{x:0.1,y:0.7,width:0.8,height:0.1},text:"正确字幕",textStart:1.2,textEnd:2.04,
        style:{fontFamily:"Microsoft YaHei",fontSize:0.08,color:"#FFFFFF",outlineColor:"#000000",outlineWidth:0.005,bold:true}}];
    const output=await renderRepairOperations(source,dir,ops,AbortSignal.timeout(30000));
    assert.equal(ops[0]!.start,0.2);assert.equal(ops[0]!.end,0.68);
    for(const [frame,visible] of [[38,true],[39,false]] as const){
      const file=path.join(dir,`frame-${frame}.png`);
      const extracted=await runToolProcess(resolveFfmpegExecutablePath(),["-v","error","-i",output,"-vf",`select=eq(n\\,${frame})`,"-frames:v","1",file],{cwd:dir});
      assert.equal(extracted.exitCode,0,extracted.stderr);
      const {data,info}=await sharp(file).removeAlpha().raw().toBuffer({resolveWithObject:true});
      let white=0;for(let i=0;i<data.length;i+=info.channels)if(data[i]!>200&&data[i+1]!>200&&data[i+2]!>200)white++;
      assert.equal(white>10,visible,`成片第${frame}帧的补字状态`);
    }
  } finally {await rm(dir,{recursive:true,force:true});}
});

test("裁掉原字幕后用透明描边字补回正确整句，并锁定原字幕时机", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pdd-restore-test-"));
  const reply = (delta: unknown, finish = "stop") => new Response(`data: ${JSON.stringify({choices:[{index:0,delta,finish_reason:finish}]})}\n\ndata: [DONE]\n\n`, {headers:{"content-type":"text/event-stream"}});
  try {
    const source = path.join(dir,"source.mp4");
    const made = await runToolProcess(resolveFfmpegExecutablePath(), ["-v","error","-f","lavfi","-i","color=blue:s=320x240:r=25:d=3","-c:v","libx264",source], {cwd:dir});
    assert.equal(made.exitCode,0,made.stderr);
    await writeFile(path.join(dir,"media-timeline.json"),JSON.stringify({cuts:[0,3],cues:[{start:1,end:2}]}));
    await writeFile(path.join(dir,"repair-report.json"),JSON.stringify({schemaVersion:2,specs:[],findings:[{status:"confirmed",type:"字幕错别字",captionQuote:"我会赵超",correctedCaption:"我会照抄"}],
      toolPlan:[{finding:1,tool:"RestoreCaption",start:1,end:2}]}));
    let round=0;
    const result=await editRepairVideo(path.join(dir,"report.md"),{source:"workbuddy",model:"test",fetch:async(_url,init)=>{
      const request=JSON.parse(String(init?.body)),text=JSON.stringify(request.messages);
      const match=/图片时间依次为 ([^。]+) 秒/.exec(text);
      if(match){
        const post=/逐字检查切点|裁切后的对白字幕/.test(text);
        const range=post?JSON.parse(await readFile(path.join(dir,"第01次剪辑","边界精修计划.json"),"utf8")).captionRanges[0]:undefined;
        const rows=match[1]!.split(",").map(Number).map(seconds=>{
          const visible=post?seconds>=range.textStart-1e-6&&seconds<range.textEnd-1e-6:seconds>=1&&seconds<2;
          return {seconds,caption:visible?(post?"我会照抄":"我会赵超"):"",captionStatus:visible?"readable":"absent",visual:""};
        });
        return reply({role:"assistant",content:JSON.stringify(rows)});
      }
      const action=round++===0?{name:"RestoreCaption",args:{start:0,end:3,caption:{x:0.1,y:0.7,width:0.8,height:0.1},text:"我会照抄",
        style:{fontFamily:"Microsoft YaHei",fontSize:0.08,color:"#FFFFFF",outlineColor:"#000000",outlineWidth:0.005,bold:true}}}:round===2?{name:"ExportVideo",args:{}}:undefined;
      return action?reply({role:"assistant",tool_calls:[{index:0,id:"call_"+round,type:"function",function:{name:action.name,arguments:JSON.stringify(action.args)}}]},"tool_calls"):reply({role:"assistant",content:"完成"});
    }},AbortSignal.timeout(30000));
    assert.ok(result.output);assert.equal(result.review,"");
    const work=path.dirname(result.output),record=JSON.parse(await readFile(path.join(work,"剪辑记录.json"),"utf8"));
    assert.equal(record.operations[0].text,"我会照抄");
    assert.ok(record.operations[0].textStart>record.operations[0].start);
    assert.ok(record.operations[0].textEnd<record.operations[0].end);
    const overlay=await sharp(path.join(work,"restored-caption-0.png")).ensureAlpha().raw().toBuffer();
    assert.equal(overlay[3],0);
    assert.equal(JSON.parse(await readFile(path.join(work,"成片切点复检.json"),"utf8")).passed,true);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test("agent tool calls edit the source timeline once and export a separate verified silent MP4", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pdd-editor-test-"));
  try {
    const source = path.join(dir, "source.mp4"),
      report = path.join(dir, "report.md");
    const created = await runToolProcess(
      resolveFfmpegExecutablePath(),
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=blue:s=320x240:r=25:d=3",
        "-c:v",
        "libx264",
        source,
      ],
      { cwd: dir },
    );
    assert.equal(created.exitCode, 0, created.stderr);
    await writeFile(report, "核实需要裁切和替换字幕");
    const original = await readFile(source);
    const actions = [
      ["RemoveIssue", { start: 1, end: 2 }],
      ["CoverRegion", { start: 0, end: 1, x: 0, y: 0, width: 0.2, height: 0.2 }],
      ["ReplaceCaption", { start: 2, end: 3, x: 0, y: 0.7, width: 1, height: 0.3, text: "测试" }],
      ["CropRegion", { start: 0, end: 0.5, x: 0, y: 0, width: 0.5, height: 0.5 }],
      ["RequestReview", { reason: "其他片段仍需人工复核" }],
      ["ExportVideo", {}],
    ] as const;
    const findings = actions.filter(([tool]) => tool !== "RequestReview" && tool !== "ExportVideo").map(([tool, args]) => ({
      status: "confirmed", type: "画面问题", startSeconds: "start" in args ? args.start : 0,
      endSeconds: "end" in args ? args.end : 1, evidence: "测试素材中的目标片段", action: "按指定范围修复", requiresAudio: false, tool,
    }));
    const findingsResponse = { choices: [{ index: 0, delta: { role: "assistant", content: JSON.stringify({ findings }) }, finish_reason: "stop" }] };
    const extension: import("../src/repair/video-editor.js").RepairTool = {
      name: "RemoveIssue", description: "剪除已确认的问题段落",
      parameters: { type: "object", properties: { start: { type: "number" }, end: { type: "number" } }, required: ["start", "end"] },
      execute: async () => ({ text: "此工具需要剪辑上下文", isError: true }),
      edit: async (args, _signal, context) => {
        assert.equal(context.source, source);
        context.addOperation({ name: "CutSegment", start: Number(args.start), end: Number(args.end) });
        return { text: "裁切已加入时间线" };
      },
    };
    const planned = await writeRepairReport(dir, { metadata: await readVideoStreamMetadata(source), instructions: "按测试要求改剧",
      observations: [], warnings: [], transcript: "", intervalSeconds: 1, sampleCount: 3 }, {
      source: "workbuddy", model: "test", tools: [extension], fetch: async () => new Response(`data: ${JSON.stringify(findingsResponse)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }),
    }, new AbortController().signal);
    assert.match(planned.text, /RemoveIssue/);
    let round = 0;
    const result = await editRepairVideo(
      report,
      {
        source: "workbuddy",
        model: "test", tools: [extension],
        fetch: async (_url, init) => {
          const request = JSON.parse(String(init?.body));
          assert.ok(
            request.tools.some(
              (tool: { function: { name: string } }) => tool.function.name === "ExportVideo",
            ),
          );
          assert.ok(
            !request.tools.some(
              (tool: { function: { name: string } }) => tool.function.name === "Bash",
            ),
          );
          assert.ok(!request.tools.some((tool: { function: { name: string } }) => tool.function.name === "MuteSegment"));
          const action = actions[round++];
          const delta = action
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_" + round,
                    type: "function",
                    function: { name: action[0], arguments: JSON.stringify(action[1]) },
                  },
                ],
              }
            : { role: "assistant", content: "完成" };
          const chunk = {
            id: "test",
            object: "chat.completion.chunk",
            model: "test",
            choices: [{ index: 0, delta, finish_reason: action ? "tool_calls" : "stop" }],
          };
          return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        },
      },
      new AbortController().signal,
    );
    assert.equal(result.review, "其他片段仍需人工复核");
    assert.deepEqual(await readFile(source), original);
    assert.ok(Math.abs((await readVideoStreamMetadata(result.output)).durationSeconds - 2) < 0.1);
    const log = JSON.parse(
      await readFile(path.join(path.dirname(result.output), "剪辑记录.json"), "utf8"),
    );
    assert.deepEqual(
      log.operations.map((item: { name: string }) => item.name),
      ["CutSegment", "CoverRegion", "ReplaceCaption", "CropRegion"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("已逐帧确认的字幕切段自动完整导出，并逐帧复检切点", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pdd-caption-export-"));
  try {
    const source = path.join(dir, "source.mp4");
    const created = await runToolProcess(resolveFfmpegExecutablePath(), ["-v", "error", "-f", "lavfi", "-i",
      "color=blue:s=320x180:r=25:d=3", "-c:v", "libx264", source], { cwd: dir });
    assert.equal(created.exitCode, 0, created.stderr);
    await writeFile(path.join(dir, "report.md"), "明确词项");
    await writeFile(path.join(dir, "media-timeline.json"), JSON.stringify({ cuts: [], cues: [
      { start: 1, end: 2, text: "死" }, { start: 2, end: 2.4, text: "下一句" }] }));
    await writeFile(path.join(dir, "repair-report.json"), JSON.stringify({ schemaVersion: 2, specs: [],
      findings: [{ status: "confirmed", type: "运营明确词项", spokenQuote: "死" }],
      toolPlan: [{ finding: 1, tool: "CutSegment", start: 1, end: 2 }] }));
    const original = await readFile(source);
    let ocrCalls = 0;
    const result = await editRepairVideo(path.join(dir, "report.md"), { source: "workbuddy", model: "test",
      fetch: async (_url, init) => {
        const request = JSON.parse(String(init?.body));
        assert.ok(!request.tools?.length, "精修范围已经确认，不再交给Agent猜测剪辑范围");
        const text = JSON.stringify(request.messages);
        const matches = /图片时间依次为 ([^。]+) 秒/.exec(text);
        assert.ok(matches);
        ocrCalls++;
        const post = /逐字检查切点|裁切后的对白字幕/.test(text);
        const rows = matches[1]!.split(",").map(Number).map(seconds => {
          const target = !post && seconds >= 0.8 && seconds <= 2.04;
          return { seconds, caption: target ? "死" : "", captionStatus: target ? "readable" : "absent", visual: "" };
        });
        const chunk = { choices: [{ index: 0, delta: { role: "assistant", content: JSON.stringify(rows) }, finish_reason: "stop" }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      },
    }, AbortSignal.timeout(30000));
    assert.ok(result.output);
    assert.equal(result.review, "");
    assert.ok(ocrCalls > 2);
    assert.deepEqual(await readFile(source), original);
    const work = path.dirname(result.output);
    const edits = JSON.parse(await readFile(path.join(work, "剪辑记录.json"), "utf8"));
    assert.ok(edits.operations[0].start <= 0.8);
    assert.ok(edits.operations[0].end >= 2.4);
    const checked = JSON.parse(await readFile(path.join(work, "成片切点复检.json"), "utf8"));
    assert.equal(checked.passed, true);
    assert.ok(checked.times.length >= 13);
    assert.ok(Math.abs((await readVideoStreamMetadata(result.output)).durationSeconds - 1.32) < 0.1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
