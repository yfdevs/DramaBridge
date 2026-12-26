// oxlint-disable typescript/no-floating-promises
import assert from "node:assert/strict";
import test from "node:test";
import type { DramaAiClient, TextGenerationOptions } from "@dramabridge/ai";

import { resolveTencentHuolongCreativeMetadata } from "../../src/shared/subtitle.js";
import type { TencentHuolongTaskPayload } from "../../src/shared/types.js";

function payload(overrides: Partial<TencentHuolongTaskPayload> = {}): TencentHuolongTaskPayload {
  return {
    title: "车位风波",
    summary: "沈悦因车位被占和家人发生冲突，最终通过规则维护权益。",
    episodeCount: 40,
    isAiRealPersonShortDrama: "否",
    themeType: "都市",
    keywords: [],
    costAnalysisFiles: [],
    copyrightProofFiles: [],
    productionProcessFiles: [],
    ...overrides,
  };
}

function aiClientReturning(text: string, calls: TextGenerationOptions[]): DramaAiClient {
  return {
    async generateText(options) {
      calls.push(options);
      return {
        finishReason: "stop",
        model: "test-model",
        text,
      };
    },
    async analyzeImages() {
      throw new Error("not used");
    },
    async generateImage() {
      throw new Error("not used");
    },
  };
}

test("cleans punctuation, invisible characters and emoji before filling the subtitle", async () => {
  const result = await resolveTencentHuolongCreativeMetadata(payload({
    protagonistName: "沈·悦\u200b✨",
  }), {});
  assert.equal(result.subtitle, "沈悦逆袭人生");
});

test("keeps a single-character protagonist name in a subtitle of at least six characters", async () => {
  const result = await resolveTencentHuolongCreativeMetadata(payload({ protagonistName: "九" }), {});
  assert.equal(result.subtitle, "九的逆袭人生");
});

test("retries a truncated metadata reply once with enough room for complete JSON", async () => {
  const calls: TextGenerationOptions[] = [];
  const client = aiClientReturning('{"protagonistName":"沈悦"}', calls);
  const generate = client.generateText.bind(client);
  client.generateText = async options => {
    if (!calls.length) {
      calls.push(options);
      return {text: '{"protagonistName":', finishReason: "length", model: "fixture"};
    }
    return generate(options);
  };
  const result = await resolveTencentHuolongCreativeMetadata(payload(), {aiClient: client});
  assert.equal(result.subtitle, "沈悦逆袭人生");
  assert.equal(calls.length, 2);
  assert.ok(calls[1]!.maxTokens! > calls[0]!.maxTokens!);
});

test("an unnamed protagonist stops with an actionable error after a bounded retry", async () => {
  const calls: TextGenerationOptions[] = [];
  await assert.rejects(resolveTencentHuolongCreativeMetadata(payload(), {
    aiClient: aiClientReturning('{"protagonistName":null}', calls),
  }), /PROTAGONIST_NOT_FOUND:.*protagonistName/);
  assert.equal(calls.length, 2);
});

test("missing protagonist reads original source once without changing the submitted summary", async () => {
  const value = payload();
  const originalSummary = value.summary;
  let requests = 0;
  let contexts = 0;
  const client = aiClientReturning("", []);
  client.generateText = async options => {
    requests++;
    if (requests === 2) assert.match(options.prompt, /原始剧情资料.*\n原著主人公林晚/u);
    return { finishReason: "stop", model: "fixture", text: requests === 1
      ? '{"protagonistName":null}' : '{"protagonistName":"林晚"}' };
  };
  const result = await resolveTencentHuolongCreativeMetadata(value, { aiClient: client }, async () => {
    contexts++; return "原著主人公林晚，靠刺绣手艺立身。";
  });
  assert.equal(result.subtitle, "林晚逆袭人生");
  assert.equal(requests, 2);
  assert.equal(contexts, 1);
  assert.equal(value.summary, originalSummary);
});

test("a complete AI response never fetches extra source files", async () => {
  const result = await resolveTencentHuolongCreativeMetadata(payload(), {
    aiClient: aiClientReturning('{"protagonistName":"沈悦"}', []),
  }, async () => { throw Error("extra context must remain lazy"); });
  assert.equal(result.subtitle, "沈悦逆袭人生");
});

test("rejects invented AI names that occur in neither the task nor the source", async () => {
  const calls: TextGenerationOptions[] = [];
  await assert.rejects(resolveTencentHuolongCreativeMetadata(payload(), {
    aiClient: aiClientReturning('{"protagonistName":"张无名"}', calls),
  }, async () => "原始资料只写了主人公沈悦。"), /PROTAGONIST_NOT_FOUND/);
  assert.equal(calls.length, 2);
});

test("uses backend keywords without calling AI when metadata is complete", async () => {
  const result = await resolveTencentHuolongCreativeMetadata(payload({
    protagonistName: "沈悦",
    isAiRealPersonShortDrama: "是",
    keywords: ["都市", "情感"],
    era: "当代",
    isCostume: "否",
  }), {});

  assert.equal(result.subtitle, "沈悦逆袭人生");
  assert.deepEqual(result.keywords, ["都市", "情感"]);
});

test("gets protagonist and exactly two platform keywords in one AI call", async () => {
  const calls: TextGenerationOptions[] = [];
  const result = await resolveTencentHuolongCreativeMetadata(
    payload({ isAiRealPersonShortDrama: "是" }),
    { aiClient: aiClientReturning(
      '{"protagonistName":"沈悦","keywords":["都市","情感"],"era":"当代","isCostume":false}',
      calls,
    ) },
  );

  assert.equal(calls.length, 1);
  assert.equal(result.era, "当代");
  assert.equal(result.isCostume, "否");
  assert.match(calls[0]?.prompt ?? "", /主旋律、脱贫攻坚/u);
  assert.equal(result.subtitle, "沈悦逆袭人生");
  assert.deepEqual(result.keywords, ["都市", "情感"]);
});

test("falls back to title, summary and theme when AI keyword output is unusable", async () => {
  const calls: TextGenerationOptions[] = [];
  const result = await resolveTencentHuolongCreativeMetadata(
    payload({ protagonistName: "沈悦", isAiRealPersonShortDrama: "是" }),
    { aiClient: aiClientReturning(
      '{"protagonistName":"沈悦","keywords":["未知标签"],"era":"当代","isCostume":false}',
      calls,
    ) },
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(result.keywords, ["都市", "情感"]);
});

test("does not request or return keywords for a non-AI-real-person drama", async () => {
  const result = await resolveTencentHuolongCreativeMetadata(payload({
    protagonistName: "沈悦",
    isAiRealPersonShortDrama: "否",
  }), {});

  assert.deepEqual(result.keywords, []);
});

test("does not guess an unknown drama period", async () => {
  await assert.rejects(resolveTencentHuolongCreativeMetadata(payload({ isAiRealPersonShortDrama: "是" }), {
    aiClient: aiClientReturning('{"protagonistName":"沈悦","keywords":["都市","情感"],"era":null,"isCostume":false}', []),
  }), /PERIOD_NOT_FOUND/);
});

test("reads original evidence for missing period or costume and keeps fields resolved on the first pass", async () => {
  for (const first of [
    { era: null, isCostume: false },
    { era: "当代", isCostume: null },
  ]) {
    const calls: TextGenerationOptions[] = [];
    const client = aiClientReturning('{"era":"当代","isCostume":false}', calls);
    const retry = client.generateText.bind(client);
    client.generateText = async (request) => {
      if (calls.length) return retry(request);
      calls.push(request);
      return {
        finishReason: "stop", model: "fixture",
        text: JSON.stringify({ ...first, protagonistName: "沈悦", keywords: ["都市", "情感"] }),
      };
    };
    let reads = 0;
    const result = await resolveTencentHuolongCreativeMetadata(
      payload({ isAiRealPersonShortDrama: "是" }),
      { aiClient: client },
      async () => { reads++; return "2024年，沈悦穿着运动服回到小区。"; },
    );

    assert.equal(reads, 1);
    assert.equal(calls.length, 2);
    assert.match(calls[1]!.prompt, /2024年/u);
    assert.equal(result.era, "当代");
    assert.equal(result.isCostume, "否");
    assert.equal(result.protagonistName, "沈悦");
    assert.deepEqual(result.keywords, ["都市", "情感"]);
  }
});

test("preserves supplied period and costume when analyzing missing keywords", async () => {
  const result = await resolveTencentHuolongCreativeMetadata(payload({ isAiRealPersonShortDrama: "是", era: "古代", isCostume: "是" }), {
    aiClient: aiClientReturning('{"protagonistName":"沈悦","keywords":["都市","情感"],"era":"当代","isCostume":false}', []),
  });
  assert.equal(result.era, "古代");
  assert.equal(result.isCostume, "是");
});
