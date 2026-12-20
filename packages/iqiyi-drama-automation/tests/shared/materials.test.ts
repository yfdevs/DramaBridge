// oxlint-disable typescript/no-floating-promises
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { DramaAiClient } from "@dramabridge/ai";
import sharp from "sharp";

import { createIqiyiDramaTaskFixture } from "../fixtures/task-fixture.js";
import {
  buildIqiyiLandscapeCoverPrompt,
  evaluateIqiyiLandscapeCoverValidation,
  fillIqiyiCopyrightProofSources,
  fillIqiyiProductionProofSources,
  prepareIqiyiMaterials,
} from "../../src/shared/materials.js";

test("fills four copyright proof slots with the available ownership screenshots", () => {
  assert.deepEqual(
    fillIqiyiCopyrightProofSources(["jianying-1.png", "jianying-2.png"], "cover.jpg"),
    ["jianying-1.png", "jianying-2.png", "jianying-1.png", "jianying-2.png"],
  );
});

test("uses the cover for all four copyright proof slots when ownership screenshots are absent", () => {
  assert.deepEqual(
    fillIqiyiCopyrightProofSources([], "cover.jpg"),
    ["cover.jpg", "cover.jpg", "cover.jpg", "cover.jpg"],
  );
});

test("uses the cover for the production proof slot when no declaration file is provided", () => {
  assert.deepEqual(fillIqiyiProductionProofSources([], "cover.jpg"), ["cover.jpg"]);
  assert.deepEqual(
    fillIqiyiProductionProofSources(["declaration.pdf"], "cover.jpg"),
    ["declaration.pdf"],
  );
});

test("requires a readable title while allowing normal supporting poster copy", () => {
  const task = createIqiyiDramaTaskFixture();
  const prompt = buildIqiyiLandscapeCoverPrompt(task.playlet);

  assert.match(prompt, /必须由图片生成模型直接在海报画面中绘制完整中文剧名/u);
  assert.match(prompt, /爱奇艺自动化测试剧/u);
  assert.match(prompt, /都市逆袭商业海报艺术字/u);
  assert.match(prompt, /金属金或亮白渐变/u);
  assert.match(prompt, /禁止使用普通默认字体/u);
  assert.match(prompt, /允许为艺术效果重复局部标题字样/u);
  assert.match(prompt, /平台或品牌标志、水印/u);
  assert.match(prompt, /地点、年代、人物身份、剧情氛围词/u);
  assert.doesNotMatch(prompt, /整张图只能出现一处/u);
  assert.doesNotMatch(prompt, /16:9|1920x1080/u);
});

test("accepts punctuation differences, split title OCR, repetition, and relevant location copy", () => {
  const result = evaluateIqiyiLandscapeCoverValidation("吾儿亲启，珠间血海", {
    titlePresent: false,
    titleReadable: false,
    titleSeverelyIncorrect: true,
    hasProhibitedOverlay: false,
    hasClearlyUnrelatedOrGibberishText: false,
    detectedTexts: ["吾儿亲启", "吾儿亲启", "珠间血海", "扬州"],
    blockingIssues: [
      "未出现带逗号的完整准确剧名“吾儿亲启，珠间血海”",
      "“吾儿亲启”内容多次重复出现，不符合剧名仅出现一次的要求",
      "存在无关文字“扬州”",
    ],
    warnings: ["存在辅助地点文字“扬州”"],
  });

  assert.equal(result.passed, true);
  assert.deepEqual(result.failures, []);
  assert.equal(result.warnings.length, 4);
});

test("still rejects missing or clearly invalid cover text", () => {
  const result = evaluateIqiyiLandscapeCoverValidation("正确剧名", {
    titlePresent: false,
    titleReadable: false,
    titleSeverelyIncorrect: true,
    hasProhibitedOverlay: true,
    hasClearlyUnrelatedOrGibberishText: true,
    detectedTexts: ["另一部短剧", "扫码加微信", "1920x1080"],
    blockingIssues: ["出现另一部作品名称"],
    warnings: [],
  });

  assert.equal(result.passed, false);
  assert.match(result.failures.join("；"), /未检测到完整剧名/u);
  assert.match(result.failures.join("；"), /广告、水印、二维码或技术界面文字/u);
  assert.match(result.failures.join("；"), /无关的其他作品文字或乱码/u);
});

async function coverFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "iqiyi-cover-"));
  const task = createIqiyiDramaTaskFixture();
  const dir = path.join(root, task.originalTitle);
  await mkdir(dir, { recursive: true });
  task.playlet.episodeCount = 1;
  task.playlet.copyright.productionProofFiles = [];
  task.playlet.verticalCoverFile = path.join(root, "source.jpg");
  await writeFile(path.join(dir, "第1集.mp4"), "video fixture");
  const jpg = await sharp({ create: { width: 640, height: 360, channels: 3, background: "#5071a3" } }).jpeg().toBuffer();
  await writeFile(task.playlet.verticalCoverFile, jpg);
  const prompts: string[] = [];
  const reviews: string[] = [];
  const client: DramaAiClient = {
    async generateImage({ prompt }) {
      prompts.push(prompt);
      return { model: "fixture", images: [{ data: jpg, mimeType: "image/jpeg" }] };
    },
    async analyzeImages({ images }) {
      const image = images[0]!;
      assert.equal(image.type, "file");
      const info = await sharp(image.path).metadata();
      assert.deepEqual([info.width, info.height], [1920, 1080]);
      reviews.push(image.path);
      const passed = reviews.length > 1;
      return {
        model: "fixture", finishReason: "stop",
        text: JSON.stringify({
          titlePresent: passed, titleReadable: passed, titleSeverelyIncorrect: false,
          hasProhibitedOverlay: false, hasClearlyUnrelatedOrGibberishText: false,
          detectedTexts: passed ? [task.playlet.title] : [],
        }),
      };
    },
    async generateText() { throw new Error("unexpected text generation"); },
  };
  const options = {
    localMaterialRoot: root, assetDownloadDir: path.join(root, "assets"), aiClient: client,
    aiImageModel: "test", aiCoverGenerationRetryAttempts: 1,
  };
  return { root, task, options, client, prompts, reviews };
}

test("reviews a local landscape poster against the submission title before generating", async (t) => {
  const { root, task, options, client, prompts, reviews } = await coverFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  task.playlet.title = "提交的新剧名";
  const dir = path.join(root, task.originalTitle, "海报封面");
  await mkdir(dir);
  const stem = task.originalTitle + " - AI海报";
  await copyFile(task.playlet.verticalCoverFile!, path.join(dir, stem + ".jpg"));
  await writeFile(path.join(dir, stem + ".json"), JSON.stringify({
    fileName: stem + ".jpg", cacheKey: "local", promptVersion: "fixture",
  }));
  const analyze = client.analyzeImages.bind(client);
  client.analyzeImages = async (input) => {
    assert.ok(input.prompt.includes(task.playlet.title));
    const result = await analyze(input);
    return { ...result, text: JSON.stringify({
      ...JSON.parse(result.text), titlePresent: true, titleReadable: true, detectedTexts: [task.playlet.title],
    }) };
  };
  const result = await prepareIqiyiMaterials(task, { ...options, classifyOwnershipLocally: async () => "jianying" });
  assert.equal(prompts.length, 0);
  assert.deepEqual(reviews, [result.horizontalCover]);
});

test("retries only rejected covers with specific feedback and checks the final file", async (t) => {
  const { root, task, options, prompts, reviews } = await coverFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await prepareIqiyiMaterials(task, options);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /未检测到完整剧名、剧名主体无法清晰辨认/u);
  assert.equal(reviews.length, 2);
  assert.equal((await sharp(result.horizontalCover).metadata()).width, 1920);
  assert.doesNotMatch(result.horizontalCover, /last-rejected/);
  await sharp(path.join(path.dirname(result.horizontalCover), "last-rejected.jpg")).metadata();
});

test("a transient review outage rechecks the same image without buying a second generation", async (t) => {
  const { root, task, options, client, prompts, reviews } = await coverFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const analyze = client.analyzeImages.bind(client);
  client.analyzeImages = async (input) => {
    const result = await analyze(input);
    if (reviews.length === 1) throw new Error("temporary review failure");
    return result;
  };
  await prepareIqiyiMaterials(task, options);
  assert.equal(prompts.length, 1);
  assert.equal(reviews.length, 2);
  assert.equal(reviews[0], reviews[1]);
});

test("a persistent review outage stops without redrawing or accepting an unchecked image", async (t) => {
  const { root, task, options, client, prompts } = await coverFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  client.analyzeImages = async () => { throw new Error("review unavailable"); };
  await assert.rejects(prepareIqiyiMaterials(task, options), /IQIYI_DRAMA_COVER_REVIEW_FAILED/);
  assert.equal(prompts.length, 1);
  assert.equal(task.playlet.horizontalCoverFile, undefined);
});

test("a preparation timeout names the operation and stops all retries", async (t) => {
  const { root, task, options, client } = await coverFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  let requests = 0;
  let aborted = false;
  client.generateImage = async ({ signal }) => {
    requests++;
    assert.ok(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => {
      aborted = true;
      reject(signal.reason);
    }, { once: true }));
  };
  await assert.rejects(prepareIqiyiMaterials(task, options, 2_000), /MATERIAL_PREPARATION_TIMEOUT: .*横版封面 1\/2 生成及下载/u);
  assert.equal(aborted, true);
  assert.equal(requests, 1);
  assert.equal(task.playlet.horizontalCoverFile, undefined);
});

test("requires local episode videos for short-drama materials", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "iqiyi-short-drama-materials-"));
  const task = createIqiyiDramaTaskFixture();
  task.originalTitle = "短剧正片素材测试";
  task.playlet.dramaType = "short-drama";
  task.playlet.episodeCount = 2;
  await mkdir(path.join(fixtureRoot, task.originalTitle), { recursive: true });

  try {
    await assert.rejects(
      () => prepareIqiyiMaterials(task, {
        localMaterialRoot: fixtureRoot,
        assetDownloadDir: path.join(fixtureRoot, "assets"),
      }),
      /\[local-video-invalid\]/u,
    );
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});
