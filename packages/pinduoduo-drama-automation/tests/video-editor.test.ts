import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runToolProcess } from "@dramabridge/drama-script-ai";
import { resolveFfmpegExecutablePath, readVideoStreamMetadata } from "@dramabridge/media-assets";
import { writeRepairReport } from "../src/video-review/repair-report.js";
import { editRepairVideo } from "../src/repair/video-editor.js";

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
      ["ExportVideo", {}],
    ] as const;
    const findings = actions.slice(0, 3).map(([tool, args]) => ({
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
    assert.equal(result.review, "");
    assert.deepEqual(await readFile(source), original);
    assert.ok(Math.abs((await readVideoStreamMetadata(result.output)).durationSeconds - 2) < 0.1);
    const log = JSON.parse(
      await readFile(path.join(path.dirname(result.output), "剪辑记录.json"), "utf8"),
    );
    assert.deepEqual(
      log.operations.map((item: { name: string }) => item.name),
      ["CutSegment", "CoverRegion", "ReplaceCaption"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
