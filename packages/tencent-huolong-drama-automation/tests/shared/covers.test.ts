import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import type { DramaAiClient } from "@dramabridge/ai";
import { reportTencentHuolongDramaTaskErrorApi } from "../../src/api/task.js";
import { prepareTencentHuolongCovers } from "../../src/shared/covers.js";
import { createTencentHuolongTaskFixture } from "../fixtures/task-fixture.js";

async function fixture(t: TestContext, rankingReplies: Array<string | Error>, retries = 2, landscapeReplies: string[] = [], portraitReplies: string[] = [], cardReplies: string[] = []) {
  const task = createTencentHuolongTaskFixture();
  const passed = JSON.stringify({ verdict: "pass", visibleText: task.playlet.title, reason: "完整居中" });
  const root = await mkdtemp(path.join(tmpdir(), "huolong-cover-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = fileURLToPath(new URL("../../../media-assets/models/clip-q8/self-test.png", import.meta.url));
  const data = await readFile(source);
  const rankingPrompts: string[] = [];
  const landscapePrompts: string[] = [];
  const portraitPrompts: string[] = [];
  const cardPrompts: string[] = [];
  const reviewed: string[] = [];
  const aiClient: DramaAiClient = {
    async generateImage(request) {
      assert.equal(request.count, 1);
      if (request.size === "2450x800") rankingPrompts.push(request.prompt);
      if (request.size === "1920x1080") landscapePrompts.push(request.prompt);
      if (request.size === "1024x1440") portraitPrompts.push(request.prompt);
      if (request.size === "1500x1200") cardPrompts.push(request.prompt);
      return { images: [{ data, mimeType: "image/png" }], model: "fixture" };
    },
    async analyzeImages(request) {
      let answer: string | Error;
      if (request.prompt.includes("整幅横幅")) {
        const image = request.images[0];
        assert.ok(image?.type === "file");
        await access(image.path);
        reviewed.push(image.path);
        answer = rankingReplies.shift() ?? Error("意外的复核");
      } else if (request.prompt.includes("竖版封面")) {
        answer = portraitReplies.shift() ?? passed;
      } else if (request.prompt.includes("横版卡片图")) {
        answer = cardReplies.shift() ?? passed;
      } else {
        answer = landscapeReplies.shift() ?? passed;
      }
      if (answer instanceof Error) throw answer;
      return { text: answer, model: "fixture", finishReason: "stop" };
    },
    async generateText() { throw Error("unused"); },
  };
  const run = () => prepareTencentHuolongCovers([source], task, {
    aiClient, aiImageModel: "fixture", assetDownloadDir: root, aiCoverGenerationRetryAttempts: retries,
  }, "沈悦用规则化解车位争执。");
  return { run, rankingPrompts, landscapePrompts, portraitPrompts, cardPrompts, reviewed };
}

test("landscape artwork reserves the lower third for local typesetting on every attempt", async t => {
  const title = createTencentHuolongTaskFixture().playlet.title;
  const f = await fixture(t, ["PASS"], 1, [
    JSON.stringify({ verdict: "fail", visibleText: "", reason: "缺少目标剧名" }),
    JSON.stringify({ verdict: "pass", visibleText: title, reason: "剧名完整" }),
  ]);
  await f.run();
  assert.equal(f.landscapePrompts.length, 2);
  for (const prompt of f.landscapePrompts) {
    assert.match(prompt, /底部排印剧名.*上方三分之二/);
    assert.match(prompt, /无字画面/);
    assert.match(prompt, /沈悦用规则化解车位争执/);
    assert.ok(!prompt.includes(title));
  }
  assert.match(f.landscapePrompts[1]!, /缺少目标剧名/);
});

test("review outage and contradictory verdict keep the same image across a task retry", async t => {
  const f = await fixture(t, [Error("timeout"), '{"verdict":"pass","visibleText":"广告","reason":""}', "pass。"]);
  await assert.rejects(f.run(), /榜单封面验图未能确认.*pending.jpg/);
  await access(f.reviewed[0]!);
  await Promise.all([f.run(), f.run()]);
  assert.equal(f.rankingPrompts.length, 1);
  assert.equal(f.reviewed.length, 3);
  assert.equal(new Set(f.reviewed).size, 1);
  await f.run();
  assert.equal(f.reviewed.length, 3);
});

test("only an evidenced rejection redraws the banner and supplies the correction", async t => {
  const rejected = JSON.stringify({ verdict: "fail", visibleText: "SALE", reason: "右下角招牌有字" });
  const accepted = JSON.stringify({ verdict: "pass", visibleText: "", reason: "横幅无字" });
  const f = await fixture(t, [rejected, accepted]);
  const result = await f.run();
  assert.equal(f.rankingPrompts.length, 2);
  assert.match(f.rankingPrompts[1]!, /右下角招牌有字/);
  const dir = path.dirname(result.ranking);
  assert.match(await readFile(path.join(dir, "last-rejected.txt"), "utf8"), /SALE/);
  await access(path.join(dir, "last-rejected.jpg"));
  await access(result.ranking);
});

test("exhausted image budget reports the observed defect and keeps the rejected image", async t => {
  const f = await fixture(t, ['{"verdict":"fail","visibleText":"ABC","reason":"左上角有字"}'], 0);
  const failure = await f.run().then(() => assert.fail("expected rejection"), error => error as Error);
  assert.match(failure.message, /榜单封面校验未通过.*左上角有字.*last-rejected.jpg/);
  let received = false;
  await reportTencentHuolongDramaTaskErrorApi({
    accountTaskId: 89, workerId: "test-worker", attemptCount: 2, failStage: "OTHER", errorMessage: failure.message,
    client: { async post<T>(_endpoint: string, body: unknown) {
      const payload = body as { errorMessage: string; resultJson: { aiFailureMaterials: Array<{ files: Array<{ name: string; dataUrl: string }> }> } };
      const files = payload.resultJson.aiFailureMaterials[0]!.files;
      assert.equal(files.length, 2);
      assert.match(files[0]!.dataUrl, /^data:image\/png;base64,/);
      assert.equal(files[1]!.name, "last-rejected.jpg");
      const rejected = path.join(path.dirname(f.reviewed[0]!), files[1]!.name);
      assert.equal(files[1]!.dataUrl, "data:image/jpeg;base64," + await readFile(rejected, "base64"));
      assert.doesNotMatch(payload.errorMessage, /base64,/);
      received = true;
      return { code: 0, data: true } as T;
    } },
  });
  assert.ok(received);
  assert.equal(f.rankingPrompts.length, 1);
});

test("portrait requires a visible title and redraws a titleless result", async t => {
  const title = createTencentHuolongTaskFixture().playlet.title;
  const f = await fixture(t, ["PASS"], 1, [], [
    JSON.stringify({ verdict: "fail", visibleText: "", reason: "缺少目标剧名" }),
    JSON.stringify({ verdict: "pass", visibleText: title, reason: "剧名完整" }),
  ]);
  await f.run();
  assert.equal(f.portraitPrompts.length, 2);
  for (const prompt of f.portraitPrompts) {
    assert.match(prompt, /竖版封面的无字画面/);
    assert.match(prompt, /底部排印剧名.*上方三分之二/);
  }
  assert.match(f.portraitPrompts[1]!, /缺少目标剧名/);
});

test("card artwork is reviewed and redrawn for residual titles or illegible layout", async t => {
  const f = await fixture(t, ["PASS"], 2, [], [], [
    JSON.stringify({ verdict: "fail", visibleText: "另一部剧", reason: "残留原剧名" }),
    JSON.stringify({ verdict: "fail", visibleText: "车位风波", reason: "标题太小" }),
  ]);
  await f.run();
  assert.equal(f.cardPrompts.length, 3);
  assert.match(f.cardPrompts[1]!, /残留原剧名/);
  assert.match(f.cardPrompts[2]!, /标题太小/);
});

test("a bare pass or contradictory OCR cannot approve a titled cover", async t => {
  const f = await fixture(t, ["PASS"], 0, [
    "PASS", JSON.stringify({ verdict: "pass", visibleText: "车位风坡", reason: "看起来正确" }),
  ]);
  await assert.rejects(f.run(), /横版封面验图未能确认/);
  await f.run();
  assert.equal(f.landscapePrompts.length, 1);
});
