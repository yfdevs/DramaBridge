import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { matchedContentTerms, confirmedTermCuts } from "../src/video-review/content-safety.js";
import { inspectionTimes, alignReading } from "../src/video-review/media-evidence.js";
import { writeRepairReport } from "../src/video-review/repair-report.js";

test("第8集普通口语中的死字，即使模型返回空结果也必须进入报告和复核计划", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "required-terms-"));
  try {
    const text = "这栋楼的地基就被压得越死";
    assert.deepEqual(matchedContentTerms(text), ["死"]);
    const timeline = { hasAudio: true, speechActivity: [], silence: [], black: [], freeze: [], cuts: [],
      cues: Array.from({ length: 60 }, (_, i) => ({ start: i, end: i + 0.8, text: i === 25 ? text : "普通对白" })) };
    assert.ok(inspectionTimes(timeline, 60).includes(25.4));
    const report = await writeRepairReport(dir, { instructions: "【画面拼接】检查拼接", metadata: {
      durationSeconds: 60, width: 1080, height: 1920, videoBitrateKbps: 6000, bitrateSource: "stream",
    } as Parameters<typeof writeRepairReport>[1]["metadata"], transcript: text, intervalSeconds: 1, sampleCount: 60,
      observations: [], warnings: [], timeline }, {
      model: "test", baseUrl: "https://example.test/v1", fetch: async () => new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '{"findings":[]}' }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } }),
    }, AbortSignal.timeout(10000));
    assert.match(report.text, /运营明确词项/);
    assert.match(report.text, /压得越死/);
    const saved = JSON.parse(await readFile(path.join(dir, "repair-report.json"), "utf8"));
    assert.ok(saved.toolPlan.some((step: { tool: string; instruction: string }) => step.tool === "RequestReview" && step.instruction.includes("同步删除")));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("同期字幕转写确认后整句剪除音视频，保留相邻对白；孤立识字不能确认", () => {
  const cues = [{ start: 22.4, end: 23.94, text: "风吹得越狠" },
    { start: 24.2, end: 26.66, text: "这栋楼的地基就被压得越死" },
    { start: 28.16, end: 29.54, text: "大楼就越稳" }];
  const captions = [{ seconds: 25.4, caption: cues[1]!.text, probableSpeech: true }];
  const [cut] = confirmedTermCuts(cues, captions, 43.12);
  assert.ok(cut);
  assert.equal(cut.start, 23.95);
  assert.equal(cut.end, 26.91);
  assert.ok(cut.start > cues[0]!.end && cut.start < cues[1]!.start);
  assert.ok(cut.end > cues[1]!.end && cut.end < cues[2]!.start);
  assert.deepEqual(confirmedTermCuts(cues, [{ ...captions[0]!, probableSpeech: false }], 43.12), []);
  assert.deepEqual(confirmedTermCuts(cues, [{ ...captions[0]!, caption: "字幕没有死字" }], 43.12), []);
  const touching = [{ start: 17, end: 19.44, text: "前句" }, { start: 19.44, end: 21.28, text: "怎能凭此定我的死罪" }, { start: 21.28, end: 23, text: "后句" }];
  const adjacentCut = confirmedTermCuts(touching, [{ seconds: 20.4, caption: touching[1]!.text, probableSpeech: true }], 33.46)[0]!;
  assert.equal(adjacentCut.start, 19.44);
  assert.equal(adjacentCut.end, 21.28);
  const split = [{ start: 18.68, end: 19.48, text: "啊" }, { start: 19.76, end: 20.56, text: "哼" },
    { start: 20.64, end: 22.78, text: "我许家不养吃里扒外的人" }];
  const earlyCaption = [{ seconds: 20.2, caption: "哼我许家不养吃里扒外的人", probableSpeech: true },
    { seconds: 21.7, caption: "哼我许家不养吃里扒外的人", probableSpeech: true }];
  const leadingCut = confirmedTermCuts(split, earlyCaption, 46.7, [split[2]!.text])[0]!;
  assert.ok(leadingCut.start < 19.76 && leadingCut.start > 19.48);
  assert.ok(leadingCut.end > 22.78);
});

test("模型仅建议换字时，已核实的明确词项仍生成整句音视频剪除计划", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "required-term-plan-"));
  try {
    const text = "这栋楼的地基就被压得越死";
    const timeline = { hasAudio: true, speechActivity: [{ start: 24.2, end: 26.66 }], silence: [], black: [], freeze: [], cuts: [],
      cues: [{ start: 24.2, end: 26.66, text }] };
    const item = { status: "confirmed", type: "明确词项", startSeconds: 24.2, endSeconds: 26.66,
      evidence: text, action: "把死换成紧", requiresAudio: true, spokenQuote: text, tool: "ReplaceCaption" };
    await writeRepairReport(dir, { instructions: "【画面拼接】", metadata: {
      durationSeconds: 43.12, width: 1080, height: 1920, videoBitrateKbps: 6000, bitrateSource: "stream",
    } as Parameters<typeof writeRepairReport>[1]["metadata"], transcript: text, intervalSeconds: 0.5, sampleCount: 86,
      observations: [], warnings: [], timeline, alignment: [alignReading({ seconds: 25.4, caption: text, visual: "" }, timeline)] }, {
      model: "test", baseUrl: "https://example.test/v1", fetch: async () => new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: JSON.stringify({ findings: [item] }) }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } }),
    }, AbortSignal.timeout(10000));
    const saved = JSON.parse(await readFile(path.join(dir, "repair-report.json"), "utf8"));
    assert.equal(saved.toolPlan.filter((step: { tool: string }) => step.tool === "CutSegment").length, 1);
    assert.ok(!saved.toolPlan.some((step: { tool: string }) => step.tool === "ReplaceCaption"));
    assert.equal(saved.findings.length, 1);
    assert.equal(saved.confirmed, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
