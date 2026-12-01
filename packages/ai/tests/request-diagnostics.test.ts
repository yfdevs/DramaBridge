import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OpenAiCompatibleClient } from "../src/openai-compatible-client.js";
import { writeAiImageSource } from "../src/request-diagnostics.js";

test("image failures include the exact prompt, model and original netdisk file without credentials or image payloads", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-request-diagnostic-"));
  const file = path.join(root, "normalized.png");
  const prompt = "完整提示词。\n" + "剧情与人物要求".repeat(400);
  const apiKey = "secret-test-key";
  try {
    await writeFile(file, Buffer.from([1, 2, 3]));
    await writeAiImageSource(file, { name: "原始封面.png", netdiskPath: "/短剧/测试剧/海报封面/原始封面.png", originalFile: "/download/原始封面.png" });
    t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "InputImageSensitiveContentDetected" } }, { status: 400 }));
    const client = new OpenAiCompatibleClient({ apiKey, model: "image-model", baseURL: "https://example.invalid/v1?api_key=secret-test-key", maxRetries: 0 });
    await assert.rejects(client.generateImage({ prompt, count: 2, size: "2208x1376", referenceImages: [{ type: "file", path: file }] }), error => {
      assert.ok(error instanceof Error);
      const json = error.message.split("【AI 请求内容开始】\n")[1].split("\n【AI 请求内容结束】")[0];
      const data = JSON.parse(json);
      assert.equal(data.提示词, prompt);
      assert.equal(data.模型, "image-model");
      assert.equal(data.输入图片[0].文件名, "原始封面.png");
      assert.equal(data.输入图片[0].百度网盘路径, "/短剧/测试剧/海报封面/原始封面.png");
      assert.equal(data.输入图片[0].实际输入本地路径, file);
      assert.doesNotMatch(error.message, /secret-test-key|data:image|base64/);
      assert.match(error.message, /InputImageSensitiveContentDetected/);
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("failed in-memory image requests retain a local copy instead of reporting Base64", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "rejected" }, { status: 400 }));
  const client = new OpenAiCompatibleClient({ apiKey: "test-key", model: "image-model", baseURL: "https://example.invalid/v1", maxRetries: 0 });
  let snapshot = "";
  await assert.rejects(client.generateImage({ prompt: "图片", count: 2, referenceImages: [{ type: "data-url", dataUrl: "data:image/png;base64,AQID" }] }), error => {
    assert.ok(error instanceof Error);
    const data = JSON.parse(error.message.split("【AI 请求内容开始】\n")[1].split("\n【AI 请求内容结束】")[0]);
    snapshot = data.输入图片[0].实际输入本地路径;
    assert.doesNotMatch(error.message, /AQID/);
    return true;
  });
  assert.deepEqual(await readFile(snapshot), Buffer.from([1, 2, 3]));
});

test("text and analysis failures retain system prompts and SDK status for every platform", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "unknown model" } }, { status: 404 }));
  const client = new OpenAiCompatibleClient({ apiKey: "test-key", model: "text-model", baseURL: "https://example.invalid/v1", maxRetries: 0 });
  for (const run of [
    () => client.generateText({ prompt: "剧情原文", systemPrompt: "改写要求" }),
    () => client.analyzeImages({ prompt: "识别封面", systemPrompt: "验收要求", images: [{ type: "url", url: "https://images.invalid/cover.jpg?token=secret" }] }),
  ]) {
    await assert.rejects(run(), error => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { status: number }).status, 404);
      assert.match(error.message, /【AI 请求内容开始】/);
      assert.match(error.message, /系统提示词/);
      assert.doesNotMatch(error.message, /token=secret/);
      return true;
    });
  }
});

test("image rejection diagnostics keep both the provider error and failed SDK fallback", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return calls === 1
      ? Response.json({ error: { message: "InputImageSensitiveContentDetected", code: "SensitiveImage" } }, { status: 400, headers: { "x-request-id": "provider-request-123" } })
      : Response.json({ error: { message: "model not found" } }, { status: 404 });
  });
  const client = new OpenAiCompatibleClient({ apiKey: "test-key", model: "image-model", baseURL: "https://example.invalid/v1", maxRetries: 0 });
  await assert.rejects(client.generateImage({ prompt: "完整生成要求" }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /HTTP 400.*InputImageSensitiveContentDetected/);
    assert.match(error.message, /provider-request-123/);
    assert.equal((error.cause as { status: number }).status, 404);
    assert.match(error.message, /完整生成要求/);
    assert.equal(calls, 2);
    return true;
  });
});
