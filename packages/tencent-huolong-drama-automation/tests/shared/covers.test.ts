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

async function fixture(t: TestContext, rankingReplies: Array<string | Error>, retries = 2, landscapeReplies: string[] = [], portraitReplies: string[] = []) {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-cover-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = fileURLToPath(new URL("../../../media-assets/models/clip-q8/self-test.png", import.meta.url));
  const data = await readFile(source);
  const rankingPrompts: string[] = [];
  const landscapePrompts: string[] = [];
  const portraitPrompts: string[] = [];
  const reviewed: string[] = [];
  const aiClient: DramaAiClient = {
    async generateImage(request) {
      assert.equal(request.count, 1);
      if (request.size === "2450x800") rankingPrompts.push(request.prompt);
      if (request.size === "1920x1080") landscapePrompts.push(request.prompt);
      if (request.size === "1024x1440") portraitPrompts.push(request.prompt);
      return { images: [{ data, mimeType: "image/png" }], model: "fixture" };
    },
    async analyzeImages(request) {
      let answer: string | Error = "PASS。";
      if (request.prompt.includes("整幅横幅")) {
        const image = request.images[0];
        assert.ok(image?.type === "file");
        await access(image.path);
        reviewed.push(image.path);
        answer = rankingReplies.shift() ?? Error("意外的复核");
      } else if (request.prompt.includes("竖版封面")) {
        answer = portraitReplies.shift() ?? "PASS。";
      } else {
        answer = landscapeReplies.shift() ?? "PASS。";
      }
      if (answer instanceof Error) throw answer;
      return { text: answer, model: "fixture", finishReason: "stop" };
    },
    async generateText() { throw Error("unused"); },
  };
  const run = () => prepareTencentHuolongCovers(source, createTencentHuolongTaskFixture(), {
    aiClient, aiImageModel: "fixture", assetDownloadDir: root, aiCoverGenerationRetryAttempts: retries,
  });
  return { run, rankingPrompts, landscapePrompts, portraitPrompts, reviewed };
}

test("landscape generation and redraw explicitly typeset the task title", async t => {
  const title = createTencentHuolongTaskFixture().playlet.title;
  const f = await fixture(t, ["PASS"], 1, [
    JSON.stringify({ verdict: "fail", visibleText: "", reason: "缺少目标剧名" }),
    JSON.stringify({ verdict: "pass", visibleText: title, reason: "剧名完整" }),
  ]);
  await f.run();
  assert.equal(f.landscapePrompts.length, 2);
  for (const prompt of f.landscapePrompts) {
    assert.ok(prompt.split("\n")[0]?.includes(`「${title}」内的文字逐字绘入画面`));
  }
  assert.match(f.landscapePrompts[1]!, /缺少目标剧名/);
  assert.match(f.landscapePrompts[1]!, /重绘时先排好标题/);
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
    assert.ok(prompt.startsWith("交付带标题的竖版成品海报。"));
    assert.ok(prompt.includes(`「${title}」内的文字逐字绘入画面`));
    assert.match(prompt, /不能只留空白标题区/);
  }
  assert.match(f.portraitPrompts[1]!, /缺少目标剧名/);
  assert.match(f.portraitPrompts[1]!, /重绘时先排好标题/);
});
