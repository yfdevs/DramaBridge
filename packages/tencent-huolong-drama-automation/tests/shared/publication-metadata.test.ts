/// <reference types="node" />
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { DramaAiClient, TextGenerationOptions } from "@dramabridge/ai";
import { prepareTencentHuolongPublicationMetadata, summaryIssue } from "../../src/shared/publication-metadata.js";
import { tencentHuolongTaskPayloadSchema } from "../../src/shared/types.js";
import { createTencentHuolongTaskFixture } from "../fixtures/task-fixture.js";

const polished = "沈悦的车位被占，家人却劝她息事宁人。她查清车位归属，依规维护权益，也和家人解开了误会。";

function textClient(replies: Array<string | null>, calls: TextGenerationOptions[] = []): DramaAiClient {
  return {
    async generateText(request) {
      calls.push(request);
      const value = replies.shift();
      return { text: value === undefined ? "bad json" : JSON.stringify({ summary: value }),
        finishReason: value === "截断。" ? "length" : "stop", model: "fixture" };
    },
    async generateImage() { throw Error("unexpected"); },
    async analyzeImages() { throw Error("unexpected"); },
  };
}

test("even complete metadata gets a new concise summary, with source corrections and no task mutation", async t => {
  const task = createTencentHuolongTaskFixture();
  task.playlet.title = "沈悦的选择";
  task.playlet.summary = "车未被占，沈悦打算…";
  const root = await mkdtemp(path.join(tmpdir(), "huolong-story-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, task.originalTitle);
  await mkdir(dir);
  await writeFile(path.join(dir, "剧情大纲.txt"), "沈悦查清车位归属，化解家庭误会。");
  const calls: TextGenerationOptions[] = [];
  const result = await prepareTencentHuolongPublicationMetadata(task, {
    localMaterialRoot: root, aiClient: textClient([polished], calls),
    ensureBaiduNetdiskResource: async () => { throw Error("should not download"); },
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.prompt, /校正错别字/);
  assert.match(calls[0]!.prompt, /不超过100个字符/);
  assert.match(calls[0]!.prompt, /沈悦查清车位归属/);
  assert.match(calls[0]!.prompt, /沈悦的选择/);
  assert.equal(result.summary, polished);
  assert.equal(task.playlet.summary, "车未被占，沈悦打算…");
  assert.equal(result.subtitle, "沈悦逆袭人生");
});

test("long source is accepted, an overlong or cut-off reply is rewritten rather than sliced", async () => {
  const task = createTencentHuolongTaskFixture();
  task.playlet = tencentHuolongTaskPayloadSchema.parse({ ...task.playlet, summary: task.playlet.summary.repeat(6) });
  const calls: TextGenerationOptions[] = [];
  const result = await prepareTencentHuolongPublicationMetadata(task, {
    aiClient: textClient(["剧".repeat(100) + "。", "截断。", polished], calls),
  });
  assert.match(calls[1]!.prompt, /101个字符/);
  assert.match(calls[2]!.prompt, /被截断/);
  assert.equal(result.summary, polished);
  assert.equal(summaryIssue("剧".repeat(99) + "。"), undefined);
  assert.ok(summaryIssue("剧".repeat(99) + "……"));
  assert.ok(summaryIssue("沈悦突遇"));
  assert.ok(summaryIssue("暂无简介。"));
});

test("uses both vocabulary lists and asks AI to rewrite a summary that still contains listed terms", async () => {
  const task = createTencentHuolongTaskFixture();
  const calls: TextGenerationOptions[] = [];
  const result = await prepareTencentHuolongPublicationMetadata(task, {
    aiClient: textClient(["沈悦查清真千金的身份后，终于有了翻身的机会。", polished], calls),
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0]!.prompt, /A 类绝对禁用词.*真千金/u);
  assert.match(calls[0]!.prompt, /B 类高风险词.*翻身/u);
  assert.match(calls[1]!.prompt, /简介含禁用或高风险词：千金、真千金、翻身/u);
  assert.ok(summaryIssue("沈悦听说自己是千 金，便去找家人。"));
  assert.equal(result.summary, polished);
});

test("a model reporting missing plot evidence receives extra script material before retrying", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-supplement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = createTencentHuolongTaskFixture();
  task.playlet.summary = "沈悦很委屈。";
  const calls: TextGenerationOptions[] = [];
  let downloads = 0;
  const result = await prepareTencentHuolongPublicationMetadata(task, {
    aiClient: textClient([null, polished], calls), localMaterialRoot: root,
    ensureBaiduNetdiskResource: async request => {
      downloads++;
      assert.equal(request.downloadEpisodeVideos, false);
      const directory = path.join(root, task.originalTitle);
      await mkdir(directory);
      await writeFile(path.join(directory, "剧情大纲.txt"), "沈悦依规维权，与家人和解。");
    },
  });
  assert.equal(downloads, 1);
  assert.doesNotMatch(calls[0]!.prompt, /沈悦依规维权/);
  assert.match(calls[1]!.prompt, /沈悦依规维权/);
  assert.equal(result.summary, polished);
});

test("three bad results never fall back to the input, a fragment or an empty reply", async () => {
  const task = createTencentHuolongTaskFixture();
  const calls: TextGenerationOptions[] = [];
  await assert.rejects(prepareTencentHuolongPublicationMetadata(task, {
    aiClient: textClient([task.playlet.summary, "沈悦被迫…", null], calls),
  }), /SUMMARY_INVALID/);
  assert.equal(calls.length, 3);
  await assert.rejects(prepareTencentHuolongPublicationMetadata(task, {}), /AI_CLIENT_REQUIRED_FOR_SUMMARY/);
});

test("an absent synopsis needs plot evidence and cannot be invented from just a title", async t => {
  const task = createTencentHuolongTaskFixture();
  task.playlet.summary = "";
  const root = await mkdtemp(path.join(tmpdir(), "huolong-no-synopsis-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls: TextGenerationOptions[] = [];
  const options = { localMaterialRoot: root, aiClient: textClient([polished], calls) };
  await assert.rejects(prepareTencentHuolongPublicationMetadata(task, options), /缺少剧情资料/);
  assert.equal(calls.length, 0);
  const result = await prepareTencentHuolongPublicationMetadata(task, {
    ...options, ensureBaiduNetdiskResource: async request => {
      assert.equal(request.downloadEpisodeVideos, false);
      await mkdir(path.join(root, task.originalTitle));
      await writeFile(path.join(root, task.originalTitle, "简介.txt"), polished);
    },
  });
  assert.equal(result.summary, polished);
});
