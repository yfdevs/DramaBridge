import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { captureScreenshots, prepare, startPreview } from "../src/studio.js";

test("partial asset response still produces five distinct named page captures", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-capture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch({ headless: true, ...(process.platform === "win32" ? { channel: "msedge" } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const episodes = [1, 2, 3, 4].map(number => ({
    number, status: "complete", shots: [{ id: "s" + number, start: 0, end: 7 }],
  }));
  const project = {
    id: "test", folder: dir, episodes,
    assets: ["character", "location", "prop"].flatMap(kind =>
      episodes.map(({ number }) => ({ id: kind + number, kind, episodes: [number], imageUrl: number === 4 ? "" : "ok" }))),
  };
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/import")) return route.fulfill({ json: { project } });
    if (url.pathname.endsWith("/start")) return route.fulfill({ json: { project: { ...project,
      job: { id: "task", status: "partial", errors: [{ assetId: "prop4", message: "timeout" }] } } } });
    return route.fulfill({ contentType: "text/html; charset=utf-8", body: `
      <dialog id="importDialog" open><input id="importFolder"><button id="confirmImport"
        onclick="fetch('/api/ai-studio/import');importDialog.close()">导入</button></dialog>
      <select id="projectSelect"><option>test</option></select><div id="apiDot" class="ready"></div>
      <button id="agentButton">任务</button><select id="batchAction"><option>assets</option></select>
      <button id="analyzeAll" onclick="fetch('/api/ai-studio/start')">开始</button>
      <button data-view="character" onclick="document.body.style.background='pink'">人物资产</button>
      <div class="asset-grid"><div class="asset-picture"><img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'/%3E"></div></div>
      ${episodes.map(({ number }) => `<input type="checkbox" data-select-episode="${number}">
      <button class="episode-row" data-episode="${number}" onclick="show(this)">第${number}集</button>`).join("")}
      <button data-canvas-action="width">宽度</button><div class="canvas-viewport" style="height:500px"></div>
      <script>
        function show(button) {
          button.classList.add('active');
          const n = button.dataset.episode;
          document.body.style.background = 'hsl(' + n*60 + ',50%,80%)';
          const view = document.querySelector('.canvas-viewport');
          view.innerHTML = '<div data-video-shot="s'+n+'"><video></video><button data-canvas-preview>预览</button></div>';
          const start = performance.now();
          Object.defineProperties(view.querySelector('video'), {
            currentTime: {get: () => 2 + (performance.now() - start) / 1000},
            paused: {value: false}, duration: {value: 7}, readyState: {value: 4}
          });
        }
      </script>` });
  });
  await page.goto("http://127.0.0.1:18171/ai-studio");
  const logs: string[] = [];
  const plan = await prepare(page, dir, () => {}, (_, line) => logs.push(line));
  assert.ok(logs.some(line => line.includes("prop4") && line.includes("timeout")));
  const fractions: (number | undefined)[] = [];
  await captureScreenshots(page, plan, dir, (_, fraction) => fractions.push(fraction));
  assert.deepEqual(fractions, [1, 2, 3, 4, 5].map(index => index / 6));
  const files = await readdir(dir);
  assert.deepEqual(files.sort(), ["剧创_人物资产.png", "剧创_第1集.png", "剧创_第2集.png", "剧创_第3集.png", "剧创_第4集.png"].sort());
  const images = await Promise.all(files.map(file => readFile(path.join(dir, file), "base64")));
  assert.equal(new Set(images).size, 5);
});

test("a replaced paused preview must play real frames before capture, and broken media reports the reason", async t => {
  const browser = await chromium.launch({ headless: true, ...(process.platform === "win32" ? { channel: "msedge" } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <button data-canvas-action="width">宽度</button>
    <div class="canvas-viewport" style="height:600px">
      <div data-video-shot="shot"><video></video><button data-canvas-preview>预览</button></div>
    </div>
    <script>
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      setInterval(() => { ctx.fillText(String(Date.now()), 1, 20); }, 60);
      document.querySelector('button[data-canvas-preview]').onclick = () => {
        const v = document.createElement('video');
        document.querySelector('video').replaceWith(v);
        v.srcObject = canvas.captureStream(15);
      };
    </script>`);
  const video = await startPreview(page, "shot");
  assert.ok(await video.evaluate((v: HTMLVideoElement) => v.muted && !v.paused && v.currentTime > 0));
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>("[data-canvas-preview]")!.onclick = () => {
      Object.defineProperty(document.querySelector("video"), "error", { value: { code: 3 } });
    };
  });
  await assert.rejects(startPreview(page, "shot"), /视频解码失败/);
});
