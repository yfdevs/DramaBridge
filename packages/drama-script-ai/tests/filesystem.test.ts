import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runScriptAi } from "../src/index.js";
import { openScriptAiFilesystem } from "../src/filesystem.js";

test("real filesystem MCP reads material, writes output, and blocks material writes and outside access", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dramabridge-mcp-"));
  let session: Awaited<ReturnType<typeof openScriptAiFilesystem>> | undefined;
  try {
    const materialRoot = path.join(root, "material"), outputRoot = path.join(root, "output");
    await mkdir(materialRoot);
    const source = path.join(materialRoot, "script.txt");
    await writeFile(source, "original script");
    const outside = path.join(root, "private.txt");
    await writeFile(outside, "private");
    session = await openScriptAiFilesystem({ readOnlyDirectories: [materialRoot], writableDirectories: [outputRoot] });
    const signal = AbortSignal.timeout(15000);
    const call = (name: string, args: Record<string, unknown>) => {
      const tool = session!.tools.find(tool => tool.name === name);
      assert.ok(tool, name);
      return tool.execute(args, signal);
    };
    assert.match((await call("read_text_file", { path: source })).text, /original script/);
    assert.equal((await call("read_text_file", { path: outside })).isError, true);
    assert.equal((await call("write_file", { path: source, content: "changed" })).isError, true);
    assert.equal(await readFile(source, "utf8"), "original script");
    const destination = path.join(outputRoot, "rewrite.txt");
    assert.equal((await call("write_file", { path: destination, content: "rewritten" })).isError, false);
    assert.equal(await readFile(destination, "utf8"), "rewritten");
    assert.ok(!session.tools.some(tool => tool.name === "move_file" || tool.name === "delete_file"));
  } finally {
    await session?.close();
    await rm(root, { recursive: true, force: true });
  }
});


test("runScriptAi combines built-in filesystem tools with caller-provided business tools", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dramabridge-ai-files-"));
  let requests = 0;
  try {
    await writeFile(path.join(root, "script.txt"), "原始剧本");
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      assert.ok(body.tools.some((tool: { function: { name: string } }) => tool.function.name === "read_text_file"));
      assert.ok(body.tools.some((tool: { function: { name: string } }) => tool.function.name === "query_material"));
      requests++;
      const delta = requests === 1 ? { role: "assistant", tool_calls: [
        { index: 0, id: "read_1", type: "function", function: { name: "read_text_file", arguments: JSON.stringify({ path: path.join(root, "script.txt") }) } },
        { index: 1, id: "query_1", type: "function", function: { name: "query_material", arguments: "{}" } },
      ] } : { role: "assistant", content: "文件分析完成" };
      if (requests === 2) {
        const results = body.messages.filter((message: { role: string }) => message.role === "tool");
        assert.equal(results[0].content, "原始剧本");
        assert.equal(results[1].content, "素材信息");
      }
      return new Response(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", model: "test", choices: [{ index: 0, delta, finish_reason: requests === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    };
    const result = await runScriptAi({
      model: "test", baseUrl: "https://example.test/v1", fetch,
      filesystem: { readOnlyDirectories: [root] },
      tools: [{ name: "query_material", description: "Query material", parameters: { type: "object" }, execute: async () => ({ text: "素材信息" }) }],
    }, { action: "analyze", script: "读取 script.txt 并结合素材分析" });
    assert.equal(result.text, "文件分析完成");
    assert.equal(requests, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
