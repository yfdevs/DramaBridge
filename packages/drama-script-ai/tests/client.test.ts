import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { runScriptAi, normalizeBaseUrl, createWorkbuddyFetch } from "../src/index.js";

test("pi sends the consumer's model and credentials and parses a real HTTP SSE response", async () => {
  const server = createServer(async (request, response) => {
    assert.equal(request.url, "/v1/chat/completions");
    assert.equal(request.headers.authorization, "Bearer consumer-key");
    let text = ""; for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    assert.equal(body.model, "consumer-model"); assert.equal(body.stream, true);
    assert.equal(body.max_tokens, 128);
    assert.match(body.messages.at(-1).content, /AI 调用成功/);
    response.setHeader("Content-Type", "text/event-stream");
    response.end(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "AI 调用成功" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  try {
    const result = await runScriptAi({ model: "consumer-model", baseUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`, apiKey: "consumer-key" }, { action: "test" });
    assert.equal(result.text, "AI 调用成功"); assert.equal(result.inputTokens, 10); assert.equal(result.outputTokens, 4);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("WorkBuddy transport cannot send a request to a different configured origin", async () => {
  const transport = createWorkbuddyFetch({ discoveryPath: "must-not-be-read" });
  await assert.rejects(transport("https://unrelated.example/v2/chat/completions", { method: "POST" }), /仅支持/);
});

test("expired WorkBuddy discovery produces an actionable error without exposing credentials", async () => {
  const transport = createWorkbuddyFetch({ discoveryPath: "missing-workbuddy-test-file" });
  await assert.rejects(transport("https://www.workbuddy.cn/v2/chat/completions", { method: "POST", body: "{}" }), /先启动并登录/);
});

test("base URL rejects embedded credentials and strips only the protocol's endpoint", () => {
  assert.throws(() => normalizeBaseUrl("https://user:secret@example.com/v1"), /有效/);
  assert.equal(normalizeBaseUrl("https://example.com/v1/chat/completions/"), "https://example.com/v1");
  assert.equal(normalizeBaseUrl("https://example.com/v1/messages", "anthropic-messages"), "https://example.com/v1");
});


test("WorkBuddy mode reaches the local transport without a caller-provided base URL", async () => {
  await assert.rejects(runScriptAi({
    source: "workbuddy", model: "auto",
    fetch: createWorkbuddyFetch({ discoveryPath: "missing-workbuddy-test-file" }),
  }, { action: "test" }), /先启动并登录/);
});


test("host-provided tool results are returned to the model before the final answer", async () => {
  let requests = 0, executions = 0;
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.tools[0].function.name, "read_script");
    requests++;
    const delta = requests === 1 ? { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_script", arguments: JSON.stringify({ path: "script.txt" }) } }] } : { role: "assistant", content: "分析完成" };
    if (requests === 2) {
      assert.equal(body.messages.at(-1).role, "tool");
      assert.equal(body.messages.at(-1).content, "剧本内容");
    }
    return new Response(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", model: "test", choices: [{ index: 0, delta, finish_reason: requests === 1 ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  };
  const result = await runScriptAi({ model: "test", baseUrl: "https://example.test/v1", fetch, tools: [{
    name: "read_script", description: "Read the script", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    execute: async (args, signal) => { executions++; assert.equal(args.path, "script.txt"); signal.throwIfAborted(); return { text: "剧本内容" }; },
  }] }, { action: "analyze", script: "请读取 script.txt" });
  assert.equal(requests, 2); assert.equal(executions, 1);
  assert.equal(result.text, "分析完成"); assert.equal(result.inputTokens, 20); assert.equal(result.outputTokens, 8);
});
