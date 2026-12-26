/// <reference types="node" />
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import type { DramaAiClient } from "@dramabridge/ai";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { prepareTencentHuolongEpisodeCovers } from "../../src/shared/covers.js";
import { layoutHuolongTitle } from "../../src/shared/cover-title.js";
import { prepareTencentHuolongPublicationMetadata } from "../../src/shared/publication-metadata.js";
import { fillTencentHuolongAlbumDetails } from "../../src/automation/form-controls.js";
import { createTencentHuolongTaskFixture } from "../fixtures/task-fixture.js";

process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve(import.meta.dirname, "../../../../.cache/playwright-browsers");
const { chromium } = await import("playwright");

test("bottom titles stay clear of faces and cropping across formats and typefaces", () => {
  const ctx = createCanvas(1, 1).getContext("2d");
  for (const [width, height] of [[1920, 1080], [770, 1080], [1500, 1200]] as const) {
    for (const theme of ["都市", "古风", "悬疑", "言情"])
    for (const title of ["光", "车位风波", "陪护表上少一人", "离开之后，听见你的声音", "一二三四五六七八九十一二三四五六七八九十"]) {
      const lines = layoutHuolongTitle(ctx, title, width, height, theme);
      if (title === "陪护表上少一人") assert.equal(lines.length, 1);
      assert.equal(lines.map(line => line.text).join(""), title);
      let top = height as number;
      let bottom = 0;
      for (const { text, x, y, size } of lines) {
        assert.ok(size >= Math.min(width, height) * 0.07 && size <= height * 0.135);
        const box = ctx.measureText(text);
        const left = x - box.actualBoundingBoxLeft;
        const right = x + box.actualBoundingBoxRight;
        assert.ok(left > width * 0.04 && right < width * 0.96);
        assert.ok(Math.abs((left + right) / 2 - width / 2) < 1);
        top = Math.min(top, y - box.actualBoundingBoxAscent);
        bottom = Math.max(bottom, y + box.actualBoundingBoxDescent);
      }
      assert.ok(top > height * 2 / 3);
      assert.ok(Math.abs(bottom - height * 0.91) < 1);
    }
  }
});

test("episode stills replace the unrelated netdisk poster, then the revised text and four reviewed files reach Chromium", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-album-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = createTencentHuolongTaskFixture();
  task.playlet.title = "沈悦的选择";
  task.playlet.summary = "车未被占，沈悦决定";
  const directory = path.join(root, task.originalTitle);
  await mkdir(directory);
  const first = path.join(directory, "第1集.mp4");
  await writeFile(path.join(directory, "另一部剧海报.jpg"), "this is not a valid reference");
  await promisify(execFile)(resolveFfmpegExecutablePath(), [
    "-y", "-f", "lavfi", "-i", "testsrc2=s=360x640:r=1:d=30", "-c:v", "libx264", "-threads", "1", first,
  ], { windowsHide: true });
  const summary = "沈悦的车位被占，她查清车位归属，靠规则化解了与家人之间的争执。";
  const reviewed: string[] = [];
  let generated = 0;
  const aiClient: DramaAiClient = {
    async generateText() {
      return { model: "fixture", text: JSON.stringify({ summary }), finishReason: "stop" };
    },
    async generateImage(request) {
      generated++;
      assert.equal(request.referenceImages?.length, 2);
      for (const input of request.referenceImages!) {
        assert.ok(input.type === "file");
        assert.match(path.basename(input.path), /^frame-[12]-(?:9|21)_000\.jpg$/);
        const frame = await loadImage(input.path);
        assert.deepEqual([frame.width, frame.height], [360, 640]);
      }
      assert.ok(request.prompt.includes(summary));
      assert.ok(!request.prompt.includes(task.playlet.summary));
      const base = createCanvas(240, 240);
      base.getContext("2d").fillRect(0, 0, 240, 240);
      return { model: "fixture", images: [{ data: base.toBuffer("image/png"), mimeType: "image/png" }] };
    },
    async analyzeImages(request) {
      const input = request.images[0]!;
      assert.ok(input.type === "file");
      reviewed.push(input.path);
      const image = await loadImage(input.path);
      const { width, height } = image;
      const ctx = createCanvas(width, height).getContext("2d");
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, width, height).data;
      let lit = 0;
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i]! > 200) lit++;
      const ranking = width === 2450;
      if (ranking) assert.equal(lit, 0);
      else {
        assert.ok(lit > width * height * 0.005, "rendered a readable title onto the blank fixture");
        assert.ok(!pixels.subarray(0, Math.floor(height * 2 / 3) * width * 4)
          .some((value, index) => index % 4 === 0 && value > 200), "no text above the lower third");
        assert.match(request.prompt, /画面底部.*遮挡人脸/);
        assert.ok(request.prompt.includes(task.playlet.title));
        assert.ok(!request.prompt.includes(task.originalTitle));
      }
      return { model: "fixture", finishReason: "stop", text: JSON.stringify({
        verdict: "pass", visibleText: ranking ? "" : task.playlet.title,
      }) };
    },
  };
  const options = { aiClient, localMaterialRoot: root, aiImageModel: "fixture", assetDownloadDir: path.join(root, "cache") };
  const metadata = await prepareTencentHuolongPublicationMetadata(task, options);
  const covers = await prepareTencentHuolongEpisodeCovers(first, task, options, metadata.summary);
  assert.equal(generated, 4);
  assert.equal(reviewed.length, 4);
  assert.deepEqual(await prepareTencentHuolongEpisodeCovers(first, task, options, summary), covers);
  assert.equal(generated, 4);
  assert.deepEqual(await readdir(options.assetDownloadDir), ["generated-covers"]);
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <div data-field-name="user_title"><input></div>
    <div data-field-name="second_title"><input></div>
    <div data-field-name="user_description"><textarea maxlength="100"></textarea></div>
    <input type="file" id="uploadHorCoverButton"><input type="file" id="uploadVerCoverButton">
    <input type="file" id="uploadRankCoverButton"><input type="file" id="uploadHorCardButton">
    <button dt-mpid="上传封面确定" hidden onclick="this.hidden=true">确定</button>
    <script>document.onchange = event => { if(event.target.type==="file") document.querySelector("button").hidden=false; };</script>
  `);
  await fillTencentHuolongAlbumDetails(page, task, metadata, covers, options);
  assert.equal(await page.locator("textarea").inputValue(), summary);
  assert.equal(await page.locator('[data-field-name="user_title"] input').inputValue(), task.playlet.title);
  assert.deepEqual(await page.locator('input[type="file"]').evaluateAll(nodes =>
    nodes.map(node => (node as HTMLInputElement).files?.[0]?.name)), [
    "cover-1920x1080.jpg", "cover-770x1080.jpg", "cover-2450x800.jpg", "cover-1500x1200.jpg",
  ]);
  await page.locator("textarea").clear();
  await page.locator("textarea").evaluate(input => input.setAttribute("maxlength", "8"));
  await assert.rejects(fillTencentHuolongAlbumDetails(page, task, metadata, covers, options), /未完整写入/);
});
