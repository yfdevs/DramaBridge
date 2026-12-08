import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  measureTimeline,
  alignReading,
  inspectAudioWindow,
  createEvidenceReplay,
  inspectTransitions,
  recheckSpeechWindows,
} from "../src/video-review/media-evidence.js";
import { writeRepairReport } from "../src/video-review/repair-report.js";
import { editRepairVideo } from "../src/repair/video-editor.js";
import { runToolProcess } from "@dramabridge/drama-script-ai";
import {
  resolveFfmpegExecutablePath,
  readVideoStreamMetadata,
  resolveFfprobeExecutablePath,
} from "@dramabridge/media-assets";

test("aligns silence, voiced activity and partial subtitles, replays audio and normalizes a mixed review task", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "repair-audio-"));
  const source = path.join(dir, "source.mp4");
  const signal = AbortSignal.timeout(120000);
  try {
    const created = await runToolProcess(
      resolveFfmpegExecutablePath(),
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x180:rate=25:duration=4",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=250:duration=4",
        "-af",
        "volume=0:enable='gte(t,2)'",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        source,
      ],
      { cwd: dir, signal },
    );
    assert.equal(created.exitCode, 0, created.stderr);
    const transcript = "1\n00:00:00,080 --> 00:00:01,000\n属于我家";
    const measured = await measureTimeline(source, 4, transcript, signal);
    assert.ok(measured.hasAudio);
    assert.ok(measured.silence.some((s) => s.start < 2.2 && s.end > 3.8));
    assert.ok(!measured.speechActivity.some((s) => s.start < 3.5 && s.end > 3.5));
    const reading = { seconds: 0.5, caption: "属于我家的东西", visual: "" };
    assert.equal(alignReading(reading, measured).correspondence, "部分文字重叠");
    assert.equal(
      alignReading({ ...reading, seconds: 3.5 }, measured).correspondence,
      "字幕采样点处于近静音",
    );
    const matching = alignReading(reading, { ...measured, speechActivity: [{start:0,end:1}] });
    const speechChecks = await recheckSpeechWindows(dir,4,[matching],async () => "1\n00:00:00,100 --> 00:00:00,900\n属于我家的",signal,msg => assert.fail(msg));
    assert.equal(speechChecks[0]?.cues[0]?.text,"属于我家的");
    const transitions = await inspectTransitions(source,{...measured,cuts:[1.5]},4,dir,signal);
    assert.equal(transitions.images.length,1);
    const response = {choices:[{index:0,delta:{role:"assistant",content:'{"findings":[]}'},finish_reason:"stop"}]};
    const report = await writeRepairReport(dir,{instructions:"核对对白",metadata:await readVideoStreamMetadata(source,signal),intervalSeconds:1,
      sampleCount:4,transcript,observations:[],warnings:[],alignment:[matching],timeline:measured,transitions,speechChecks},{
      model:"test",baseUrl:"https://example.test/v1",fetch:async()=>new Response(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`,{headers:{"content-type":"text/event-stream"}}),
    },signal);
    assert.match(report.text,/片段边界字幕与对白范围/);
    assert.match(report.text,/局部复识「属于我家的」/);
    const inspected = await inspectAudioWindow(source, measured, 0, 3, dir, signal);
    assert.ok(inspected.images?.[0]?.data);
    assert.match(inspected.text, /属于我家/);
    const replay = await createEvidenceReplay(dir, 1, signal);
    const audio = async (file: string) =>
      (
        await runToolProcess(
          resolveFfprobeExecutablePath(),
          [
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=index",
            "-of",
            "csv=p=0",
            file,
          ],
          { cwd: dir, signal },
        )
      ).stdout.trim();
    assert.ok(await audio(replay));
    const reportPath = path.join(dir, "report.md");
    await writeFile(reportPath, "旧版报告，字幕需复核");
    await writeFile(
      path.join(dir, "repair-report.json"),
      JSON.stringify({
        schemaVersion: 2,
        specs: [
          { name: "分辨率", status: "fail", target: "≥1080P" },
          { name: "视频平均码率", status: "fail", target: "≥6 Mbps" },
        ],
        toolPlan: [{ tool: "RequestReview", start: 0, end: 1 }],
      }),
    );
    const original = await readFile(source);
    const result = await editRepairVideo(
      reportPath,
      { model: "unused", baseUrl: "https://unused.invalid" },
      signal,
    );
    assert.ok(result.review);
    const output = await readVideoStreamMetadata(result.output, signal);
    assert.equal(output.height, 1080);
    assert.equal(output.bitrateSource, "stream");
    assert.ok(output.videoBitrateKbps >= 6000);
    assert.ok(await audio(result.output));
    assert.deepEqual(await readFile(source), original);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
