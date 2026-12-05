import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runToolProcess } from "@dramabridge/drama-script-ai";
import { resolveFfmpegExecutablePath, readVideoStreamMetadata } from "@dramabridge/media-assets";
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
      ["CutSegment", { start: 1, end: 2 }],
      ["CoverRegion", { start: 0, end: 1, x: 0, y: 0, width: 0.2, height: 0.2 }],
      ["ReplaceCaption", { start: 2, end: 3, x: 0, y: 0.7, width: 1, height: 0.3, text: "测试" }],
      ["ExportVideo", {}],
    ] as const;
    let round = 0;
    const result = await editRepairVideo(
      report,
      {
        source: "workbuddy",
        model: "test",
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
      actions.slice(0, 3).map((item) => item[0]),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
