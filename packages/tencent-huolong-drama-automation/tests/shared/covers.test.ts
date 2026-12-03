import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import type { DramaAiClient } from "@dramabridge/ai";
import { prepareTencentHuolongCovers } from "../../src/shared/covers.js";
import { createTencentHuolongTaskFixture } from "../fixtures/task-fixture.js";

async function fixture(t: TestContext, rankingReplies: Array<string | Error>, retries = 2) {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-cover-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = fileURLToPath(new URL("../../../media-assets/models/clip-q8/self-test.png", import.meta.url));
  const data = await readFile(source);
  const rankingPrompts: string[] = [];
  const reviewed: string[] = [];
  const aiClient: DramaAiClient = {
    async generateImage(request) {
      assert.equal(request.count, 1);
      if (request.size === "2450x800") rankingPrompts.push(request.prompt);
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
      }
      if (answer instanceof Error) throw answer;
      return { text: answer, model: "fixture", finishReason: "stop" };
    },
    async generateText() { throw Error("unused"); },
  };
  const run = () => prepareTencentHuolongCovers(source, createTencentHuolongTaskFixture(), {
    aiClient, aiImageModel: "fixture", assetDownloadDir: root, aiCoverGenerationRetryAttempts: retries,
  });
  return { run, rankingPrompts, reviewed };
}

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
  await assert.rejects(f.run(), /榜单封面校验未通过.*左上角有字.*last-rejected.jpg/);
  assert.equal(f.rankingPrompts.length, 1);
});
