// oxlint-disable typescript/no-floating-promises
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const workspaceRoot = path.resolve(import.meta.dirname, "../../../../");
process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(workspaceRoot, ".cache/playwright-browsers");

const [
  { chromium },
  {
    fillTencentHuolongAiCreationDeclaration,
    fillTencentHuolongNonInfringementCommitment,
    ensureTencentHuolongVideoUploadStep,
    resolveFile,
    selectTencentHuolongKeywords,
    advanceTencentHuolongWizard,
    submitTencentHuolongVideos,
    fillTencentHuolongPeriod,
  },
  {
    tencentHuolongAiCreationDeclarationFile,
    tencentHuolongNonInfringementCommitmentFile,
  },
] = await Promise.all([
  import("playwright"),
  import("../../src/automation/form-controls.js"),
  import("../../src/shared/fixed-assets.js"),
]);

const browserCacheDir = path.join(workspaceRoot, ".cache/playwright-browsers");
const cachedChromiumDirectory = (await readdir(browserCacheDir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
  .sort((left, right) => Number(right.name.split("-")[1]) - Number(left.name.split("-")[1]))[0];
assert.ok(cachedChromiumDirectory, "未找到仓库共享的 Chromium 测试浏览器");
const cachedChromiumExecutable = path.join(
  browserCacheDir,
  cachedChromiumDirectory.name,
  "chrome-win64/chrome.exe",
);

const browser = await chromium.launch({
  headless: true,
  executablePath: cachedChromiumExecutable,
});

after(async () => {
  await browser.close();
});

test("selects the verified period value and costume radio", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<div data-field-name="plot_year_drama"><div data-value=""><div class="_input_test">选择年代</div></div><div id="option" data-value="92633" hidden>当代</div></div>
      <div data-field-name="micro_series_guzhuang"><label><input type="radio" name="costume">是</label><label><input type="radio" name="costume">否</label></div>
      <script>document.querySelector('._input_test').onclick=()=>option.hidden=false;option.onclick=()=>{document.querySelector('[data-field-name="plot_year_drama"] div[data-value]').dataset.value='92633';option.hidden=true}</script>`);
    await fillTencentHuolongPeriod(page, { era: "当代", isCostume: "否" });
    assert.equal(await page.locator('[data-field-name="plot_year_drama"] div[data-value]').first().getAttribute("data-value"), "92633");
    assert.equal(await page.locator('input[name="costume"]').nth(1).isChecked(), true);
  } finally { await page.close(); }
});

test("supports the current AIGC yes/no radio and uploads its declaration", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<div data-field-name="cp_statement">
      <label><input type="radio" name="cp_statement" id="yes">是</label>
      <label><input type="radio" name="cp_statement">否</label>
      <div data-field-name="ai_creation_declaration" id="declaration" hidden><input type="file" accept="application/pdf"></div>
      </div><script>yes.onchange=()=>declaration.hidden=false</script>`);
    await fillTencentHuolongAiCreationDeclaration(page, {});
    assert.equal(await page.locator("#yes").isChecked(), true);
    assert.equal(await page.locator('input[type=file]').evaluate(e => (e as HTMLInputElement).files?.[0]?.name), "AI创作声明.pdf");
  } finally { await page.close(); }
});

test("wizard advances once and waits for the expected step, preserving validation failures", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<div id="step"></div><button>下一步</button><script>
      window.clicks=0;
      document.querySelector('button').onclick=()=>{window.clicks++;setTimeout(()=>{
        const field=document.createElement('div');field.dataset.fieldName='micro_series_mode';field.textContent='合作模式';step.append(field);
      },100)};
    </script>`);
    await advanceTencentHuolongWizard(page, "micro_series_mode", {}, 2000);
    assert.equal(await page.evaluate(() => (window as any).clicks), 1);
    await page.setContent(`<button>下一步</button><div role="alert">请填写专辑集数</div>`);
    await assert.rejects(advanceTencentHuolongWizard(page, "budget_str", {}, 100), /WIZARD_STEP_NOT_READY.*请填写专辑集数/);
  } finally { await page.close(); }
});

test("a success toast on the album creation page cannot confirm video submission", async () => {
  const page = await browser.newPage();
  try {
    await page.route("https://huolong.test/kairos/album/create", route => route.fulfill({
      contentType: "text/html; charset=utf-8", body: '<button dt-mpid="video_submit_click">提交</button><div>提交成功</div>',
    }));
    await page.goto("https://huolong.test/kairos/album/create");
    await assert.rejects(submitTencentHuolongVideos(page, {}, { cid: "album-1", saved: 60, total: 70 }, 100), /VIDEO_SUBMIT_FAILED/);
  } finally { await page.close(); }
});

test("accepts the submitted album detail only with the full expected episode count and a ten-second settle", async () => {
  const page = await browser.newPage();
  let count = 88;
  try {
    await page.route("https://huolong.test/**", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: route.request().url().includes("/publish")
        ? `<button dt-mpid="video_submit_click" onclick="location.href='/kairos/list/album-1'">提交</button>`
        : `<main>专辑正片数：${count}/${count} 专辑内容审核中</main>`,
    }));
    await page.goto("https://huolong.test/kairos/publish");
    await assert.rejects(submitTencentHuolongVideos(page, {}, { cid: "album-1", saved: 89, total: 89 }, 100), /VIDEO_SUBMIT_FAILED/);
    count = 89;
    await page.goto("https://huolong.test/kairos/publish");
    await assert.rejects(submitTencentHuolongVideos(page, {}, { cid: "other", saved: 89, total: 89 }, 100), /VIDEO_SUBMIT_FAILED/);
    await page.goto("https://huolong.test/kairos/publish");
    const started = Date.now();
    await submitTencentHuolongVideos(page, {}, { cid: "album-1", saved: 89, total: 89 }, 1000);
    assert.ok(Date.now() - started >= 10_000);
    assert.match(page.url(), /\/kairos\/list\/album-1$/);
  } finally { await page.close(); }
});

test("submits 60 then 10 episodes through the same album detail and verifies both counts", async () => {
  const { uploadTencentHuolongEpisodePages } = await import("../../src/automation/publish-runner.js");
  const directory = await mkdtemp(path.join(tmpdir(), "huolong-page-batches-"));
  const page = await browser.newPage();
  const files = Array.from({ length: 70 }, (_, index) => path.join(directory, `测试-第${index + 1}集.mp4`));
  const selected: string[][] = [];
  let saved = 0;
  const uploadUrl = "/kairos/publish/cid/vid?batch=1&cid=sample&from=detail";
  try {
    await Promise.all(files.map(file => writeFile(file, "test")));
    await page.exposeFunction("recordSelection", (names: string[]) => { selected.push(names); });
    await page.route("https://huolong.test/**", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/kairos/list/sample") {
        saved += selected.at(-1)?.length ?? 0;
        return route.fulfill({ contentType: "text/html; charset=utf-8", body:
          `<main>专辑正片数：${saved}/70</main><a href="${uploadUrl}">上传视频</a>` });
      }
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: `
        <input id="VideoUploader-UploadButton" type="file" multiple><div id="rows"></div>
        <header>上传完成（60/60）</header>
        <button disabled dt-mpid="video_submit_click" onclick="location.href='/kairos/list/sample'">提交</button>
        <script>
          const input = document.querySelector("input");
          input.__reactFiber$test = { memoizedProps: {options: {maxUploadNumber: ${saved === 0 ? 60 : 10}}},
            return: {memoizedProps: {value: {video_num: ${saved}, video_remain_num: ${70 - saved}}}} };
          input.onchange = async () => {
            const names = Array.from(input.files, file => file.name);
            await window.recordSelection(names);
            for (const [offset, name] of names.entries()) {
              const index = ${saved} + offset + 1;
              rows.insertAdjacentHTML("beforeend", '<section data-g-index="'+index+'"><header>上传成功</header>'
                + '<label data-field-name="video.video_title"><input value="'+name.slice(0, -4)+'"></label></section>');
            }
            document.querySelector("button").disabled = false;
          };
        </script>` });
    });
    await page.goto(`https://huolong.test${uploadUrl}`);
    const startTime = Date.now();
    await uploadTencentHuolongEpisodePages(page, files, {});
    assert.deepEqual(selected, [files.slice(0, 60), files.slice(60)].map(batch => batch.map(file => path.basename(file))));
    assert.equal(saved, 70);
    assert.ok(Date.now() - startTime >= 20_000);
    assert.equal(new URL(page.url()).pathname, "/kairos/list/sample");
  } finally {
    await page.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("stops before selecting files if the upload page reports zero quota or unexpected saved episodes", async () => {
  const { uploadTencentHuolongEpisodePages } = await import("../../src/automation/publish-runner.js");
  const page = await browser.newPage();
  try {
    await page.route("https://huolong.test/**", route => route.fulfill({ contentType: "text/html",
      body: '<input type="file" id="VideoUploader-UploadButton">' }));
    await page.goto("https://huolong.test/kairos/publish/cid/vid?batch=1&cid=sample");
    for (const saved of [0, 10]) {
      await page.locator("input").evaluate((element, count) => Object.assign(element, {
        __reactFiber$test: { memoizedProps: { options: { maxUploadNumber: 0 }, value: { video_num: count, video_remain_num: 0 } } },
      }), saved);
      await assert.rejects(uploadTencentHuolongEpisodePages(page, ["第1集.mp4"], {}),
        saved ? /cid=sample.*VIDEO_COUNT_MISMATCH/ : /cid=sample.*VIDEO_UPLOAD_CAPACITY/);
    }
  } finally { await page.close(); }
});

test("checks the AI declaration before uploading the bundled PDF", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <style>body { margin: 0; padding-top: 650px; padding-bottom: 600px; }
      #fixed-actions { position: fixed; bottom: 0; height: 100px; left: 0; right: 0; background: white; z-index: 20; }</style>
      <div id="fixed-actions">固定操作栏</div>
      <div data-field-name="cp_statement">
        <label>
          <input id="ai-confirmation" type="checkbox">
          <span>我确认本作品为全AI创作内容</span>
        </label>
        <div id="ai-declaration" data-field-name="ai_creation_declaration" hidden>
          <button type="button">上传文件</button>
          <input id="ai-declaration-file" hidden accept="application/pdf" type="file">
        </div>
      </div>
      <script>
        document.querySelector('#ai-confirmation').addEventListener('change', (event) => {
          document.querySelector('#ai-declaration').hidden = !event.currentTarget.checked;
        });
      </script>
    `);

    await fillTencentHuolongAiCreationDeclaration(page, {});

    assert.equal(await page.locator("#ai-confirmation").isChecked(), true);
    assert.equal(await page.locator("#ai-declaration").isVisible(), true);
    const uploadedNames = await page.locator("#ai-declaration-file").evaluate(
      (element) => Array.from((element as HTMLInputElement).files ?? [], (file) => file.name),
    );
    assert.deepEqual(uploadedNames, ["AI创作声明.pdf"]);
    assert.equal(path.basename(tencentHuolongAiCreationDeclarationFile), "AI创作声明.pdf");
    assert.equal(path.basename(tencentHuolongNonInfringementCommitmentFile), "权利声明.pdf");
  } finally {
    await page.close();
  }
});

test("materializes an inlined PDF asset before Playwright upload", async () => {
  const assetDownloadDir = await mkdtemp(path.join(tmpdir(), "huolong-fixed-asset-"));
  try {
    const file = await resolveFile(
      "data:application/pdf;base64,JVBERi0xLjcK",
      { assetDownloadDir },
    );
    assert.equal(path.extname(file), ".pdf");
    assert.deepEqual(await readFile(file), Buffer.from("%PDF-1.7\n"));
  } finally {
    await rm(assetDownloadDir, { recursive: true, force: true });
  }
});

test("uploads the bundled rights declaration as the non-infringement commitment", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <div data-field-name="personal_commitment_letter_file">
        <button type="button">上传文件</button>
        <input id="non-infringement-file" hidden accept="application/pdf" type="file">
      </div>
    `);

    await fillTencentHuolongNonInfringementCommitment(page, {});

    const uploadedNames = await page.locator("#non-infringement-file").evaluate(
      (element) => Array.from((element as HTMLInputElement).files ?? [], (file) => file.name),
    );
    assert.deepEqual(uploadedNames, ["权利声明.pdf"]);
  } finally {
    await page.close();
  }
});

test("selects two keywords in the micro_series_keyword field", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <div data-field-name="micro_series_keyword">
        <span class="_item_demo" role="button"><span>情感</span></span>
        <span class="_item_demo" role="button"><span>都市</span></span>
        <span class="_item_demo" role="button"><span>喜剧</span></span>
        <div id="keyword-error">关键词至少选择2个</div>
      </div>
      <script>
        const root = document.querySelector('[data-field-name="micro_series_keyword"]');
        root.querySelectorAll('[role="button"]').forEach((button) => {
          button.addEventListener('click', () => {
            button.classList.toggle('_selected_demo');
            const selected = root.querySelectorAll('._selected_demo').length;
            document.querySelector('#keyword-error').hidden = selected >= 2;
          });
        });
      </script>
    `);

    await selectTencentHuolongKeywords(page, ["都市", "情感"], {});

    assert.match(await page.getByRole("button", { name: "都市" }).getAttribute("class") ?? "", /selected/u);
    assert.match(await page.getByRole("button", { name: "情感" }).getAttribute("class") ?? "", /selected/u);
    assert.equal(await page.locator("#keyword-error").isVisible(), false);
  } finally {
    await page.close();
  }
});

test("refreshes once when the post-contract video step stays blank", async () => {
  const page = await browser.newPage();
  let loadCount = 0;
  try {
    await page.route("https://huolong.test/upload", async (route) => {
      loadCount += 1;
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: loadCount === 1
          ? "<html><body><main></main></body></html>"
          : `<html><body>
              <button id="local-upload" type="button">本地上传</button>
              <div id="upload-slot"></div>
              <script>
                document.querySelector('#local-upload').addEventListener('click', () => {
                  document.querySelector('#upload-slot').innerHTML =
                    '<input id="video-input" type="file" accept="video/mp4">';
                });
              </script>
            </body></html>`,
      });
    });
    await page.goto("https://huolong.test/upload");

    await ensureTencentHuolongVideoUploadStep(page, {}, 100);

    assert.equal(loadCount, 2);
    assert.equal(await page.locator("#video-input").count(), 1);
  } finally {
    await page.close();
  }
});
