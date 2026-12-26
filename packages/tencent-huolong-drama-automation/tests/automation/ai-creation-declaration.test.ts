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
    chooseTheme,
    submitAndOpenVideoStep,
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
    await assert.rejects(advanceTencentHuolongWizard(page, "budget_str", {}, 1000), /WIZARD_STEP_NOT_READY.*请填写专辑集数/);
  } finally { await page.close(); }
});

test("subtitle validation repairs just the rejected field and retries the wizard once", async () => {
  const page = await browser.newPage();
  try {
    for (const [original, repaired, acceptsRepair] of [
      ["沈·悦逆袭人生", "沈悦逆袭人生", true],
      ["Alice逆袭人生", "爱丽丝逆袭人生", true],
      ["Alice逆袭人生", "爱丽丝逆袭人生", false],
    ] as const) {
      await page.setContent(`<div data-field-name="second_title"><input value="${original}"></div>
        <div role="alert" hidden>副标题存在特殊字符</div><button>下一步</button>
        <script>window.clicks=0;document.querySelector('button').onclick=()=>{
          window.clicks++;
          if (${acceptsRepair} && document.querySelector('input').value==='${repaired}') {
            document.querySelector('button').outerHTML='<div data-field-name="micro_series_mode">合作模式</div>';
          } else document.querySelector('[role=alert]').hidden=false;
        };</script>`);
      let calls = 0;
      const advance = advanceTencentHuolongWizard(page, "micro_series_mode", {
        aiClient: {
          async generateText({ prompt }) {
            calls++;
            assert.ok(prompt.includes(original) && prompt.includes("副标题存在特殊字符"));
            return { text: repaired, finishReason: "stop", model: "test" };
          },
          async generateImage() { throw new Error("unexpected image generation"); },
          async analyzeImages() { throw new Error("unexpected image analysis"); },
        },
      }, 1000);
      if (acceptsRepair) await advance;
      else await assert.rejects(advance, error => error instanceof Error && !error.cause && /副标题存在特殊字符/.test(error.message));
      assert.equal(calls, 1);
      assert.equal(await page.locator("input").inputValue(), repaired);
      assert.equal(await page.evaluate(() => (window as any).clicks), 2);
    }
  } finally { await page.close(); }
});

test("repairs a summary rejected for sensitive terms and retries the same step once", async () => {
  const page = await browser.newPage();
  const original = "林晚从族谱中查清了真千金的身世，终于和家人团聚。";
  const revised = "林晚查清了家人的身世，终于和他们团聚。";
  try {
    await page.setContent(`<div data-field-name="user_description"><textarea>${original}</textarea></div>
      <div data-field-name="second_title"><input value="林晚逆袭人生"></div>
      <div role="alert" hidden>内容简介包含敏感词：千金、真千金、族谱，请修改</div><button>下一步</button>
      <script>window.clicks=0;document.querySelector('button').onclick=()=> {
        window.clicks++;
        if (document.querySelector('textarea').value==='${revised}') {
          document.querySelector('button').outerHTML='<div data-field-name="micro_series_mode">合作模式</div>';
        } else document.querySelector('[role=alert]').hidden=false;
      };</script>`);
    let calls = 0;
    const options = {
      aiClient: {
        async generateText({ prompt }: { prompt: string }) {
          assert.match(prompt, /内容简介包含敏感词：千金、真千金、族谱/u);
          assert.match(prompt, /B 类高风险词.*翻身/u);
          calls++;
          return { text: calls === 1 ? "林晚通过族谱查清了家人的身世，终于和他们团聚。" : revised, finishReason: "stop", model: "test" };
        },
        async generateImage() { throw new Error("unexpected image generation"); },
        async analyzeImages() { throw new Error("unexpected image analysis"); },
      },
    };
    await assert.rejects(advanceTencentHuolongWizard(page, "micro_series_mode", options, 1_000), /TEXT_REPAIR_FAILED/);
    assert.equal(await page.locator("textarea").inputValue(), original);
    assert.equal(await page.evaluate(() => (window as any).clicks), 1);
    await advanceTencentHuolongWizard(page, "micro_series_mode", options, 1_000);
    assert.equal(await page.locator("textarea").inputValue(), revised);
    assert.equal(await page.locator("input").inputValue(), "林晚逆袭人生");
    assert.equal(await page.evaluate(() => (window as any).clicks), 3);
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

test("reconciles a stuck upload tab with the persisted album before reporting its batch result", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const upload = "https://huolong.test/kairos/publish/cid/vid?batch=1&cid=sample";
  let persisted = 59;
  let underReview = false;
  let redirect = false;
  let clicks = 0;
  try {
    await page.exposeFunction("recordSubmit", () => { clicks++; });
    await context.route("https://huolong.test/**", route => {
      const url = new URL(route.request().url());
      if (redirect && url.pathname === "/kairos/list/sample") {
        return route.fulfill({ status: 302, headers: { location: "/kairos/list/other" } });
      }
      const body = url.pathname.includes("/publish")
        ? '<button dt-mpid="video_submit_click" onclick="recordSubmit()">提交</button>'
        : `<main>专辑正片数：${persisted}/75 ${underReview ? "专辑内容审核中" : "草稿"}</main>`;
      return route.fulfill({ contentType: "text/html; charset=utf-8", body });
    });
    const submit = () => submitTencentHuolongVideos(page, {}, { cid: "sample", saved: 60, total: 75 }, 400);
    await page.goto(upload);
    await assert.rejects(submit(), /详情页显示59\/75/);
    assert.equal(page.url(), upload);
    persisted = 75;
    await assert.rejects(submit(), /详情页显示75\/75/);
    underReview = true;
    redirect = true;
    await assert.rejects(submit(), /VIDEO_SUBMIT_FAILED/);
    redirect = false;
    assert.equal(await submit(), 75);
    assert.equal(new URL(page.url()).pathname, "/kairos/list/sample");
    await page.goto(upload);
    persisted = 60;
    underReview = false;
    assert.equal(await submit(), 60);
    assert.equal(new URL(page.url()).pathname, "/kairos/list/sample");
    assert.equal(clicks, 5);
    assert.deepEqual(context.pages(), [page]);
  } finally { await context.close(); }
});

test("saves the confirmation and Tencent business rejection in the failure bundle", async () => {
  const { captureAutomationFailureDiagnostics } = await import("@dramabridge/automation-logging");
  const { episodeSubmitDetails } = await import("../../src/automation/episode-submit-trace.js");
  const directory = await mkdtemp(path.join(tmpdir(), "huolong-submit-diagnostics-"));
  const page = await browser.newPage();
  const endpoint = "/trpc.creator_center.backend.VideoFusion/BatchSubmitVideo";
  try {
    await page.route("https://mp.v.qq.com/**", route => route.request().method() === "POST"
      ? route.fulfill({ json: { code: 123, message: "第61集文件重复" } })
      : route.fulfill({ contentType: "text/html; charset=utf-8", body:
        `<button onclick="notice.hidden=false">提交</button><div id="notice" hidden role="dialog">
          <button onclick="fetch('${endpoint}',{method:'POST'})">继续提交</button></div>` }));
    await page.goto("https://mp.v.qq.com/kairos/publish");
    await assert.rejects(submitTencentHuolongVideos(page, {}, { cid: "sample", saved: 91, total: 91 }, 3000), /code=123.*第61集文件重复/);
    const bundle = await captureAutomationFailureDiagnostics({
      platform: "tencent-huolong-drama", runDataDir: directory, page,
      error: new Error("提交失败"), details: episodeSubmitDetails(page),
    });
    assert.ok(bundle);
    const trace = JSON.parse(await readFile(bundle.recordFile, "utf8")).details.videoSubmit;
    assert.equal(trace.confirmationObserved, true);
    assert.equal(trace.confirmationClicked, true);
    assert.ok(trace.submitClickedAt);
    assert.equal(trace.attempts.length, 1);
    assert.equal(trace.attempts[0].httpStatus, 200);
    assert.equal(trace.attempts[0].code, 123);
    assert.equal(trace.attempts[0].message, "第61集文件重复");
  } finally {
    await page.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("retains a transient Tencent rejection after the toast disappears", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<button dt-mpid="video_submit_click" onclick="toast.hidden=false;setTimeout(()=>toast.remove(),400)">提交</button>
      <div class="toast" id="toast" hidden>提交失败 (123)：第61集文件重复</div>`);
    await assert.rejects(submitTencentHuolongVideos(page, {}, { cid: "sample", saved: 91, total: 91 }, 700),
      /VIDEO_SUBMIT_FAILED.*第61集文件重复/);
    assert.equal(await page.locator("#toast").count(), 0);
    const { episodeSubmitDetails } = await import("../../src/automation/episode-submit-trace.js");
    const trace = episodeSubmitDetails(page)?.videoSubmit;
    assert.equal(trace?.confirmationObserved, false);
    assert.equal(trace.confirmationClicked, false);
    assert.equal(trace.pageError, "提交失败 (123)：第61集文件重复");
    assert.deepEqual(trace.attempts, []);
  } finally { await page.close(); }
});

test("submits 60 then 31 episodes through the same album detail and verifies both counts", async () => {
  const { uploadTencentHuolongEpisodePages } = await import("../../src/automation/publish-runner.js");
  const directory = await mkdtemp(path.join(tmpdir(), "huolong-page-batches-"));
  const page = await browser.newPage();
  const files = Array.from({ length: 91 }, (_, index) => path.join(directory, `测试-第${index + 1}集.mp4`));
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
          `<main>专辑正片数：${saved}/91</main><a href="${uploadUrl}">上传视频</a>` });
      }
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: `
        <input id="VideoUploader-UploadButton" type="file" multiple><div id="rows"></div>
        <header>上传完成（60/60）</header>
        <button disabled dt-mpid="video_submit_click" onclick="${saved ? 'setTimeout(()=>notice.hidden=false, 3800)' : "location.href='/kairos/list/sample'"}">提交</button>
        <div role="dialog" hidden id="notice">发布提醒<button onclick="location.href='/kairos/list/sample'">继续提交</button></div>
        <script>
          const input = document.querySelector("input");
          input.__reactFiber$test = { memoizedProps: {options: {maxUploadNumber: ${saved === 0 ? 60 : 31}}},
            return: {memoizedProps: {value: {video_num: ${saved}, video_remain_num: ${91 - saved}}}} };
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
    assert.equal(saved, 91);
    assert.ok(Date.now() - startTime >= 20_000);
    assert.equal(new URL(page.url()).pathname, "/kairos/list/sample");
  } finally {
    await page.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("uploads the first processed batch before requesting later episodes and respects page capacity", async () => {
  const { uploadTencentHuolongEpisodePages } = await import("../../src/automation/publish-runner.js");
  const directory = await mkdtemp(path.join(tmpdir(), "huolong-stream-batches-"));
  const page = await browser.newPage();
  const files = Array.from({ length: 13 }, (_, index) => path.join(directory, `测试-第${index + 1}集.mp4`));
  let saved = 0;
  let selected = 0;
  const requested: number[][] = [];
  const uploadUrl = "/kairos/publish/cid/vid?batch=1&cid=stream";
  try {
    await Promise.all(files.map(file => writeFile(file, "test")));
    await page.exposeFunction("recordSelection", (count: number) => { selected = count; });
    await page.route("https://huolong.test/**", route => {
      if (new URL(route.request().url()).pathname === "/kairos/list/stream") {
        saved += selected;
        selected = 0;
        return route.fulfill({ contentType: "text/html; charset=utf-8", body:
          `<main>专辑正片数：${saved}/13</main><a href="${uploadUrl}">上传视频</a>` });
      }
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: `
        <input id="VideoUploader-UploadButton" type="file" multiple><div id="rows"></div>
        <button dt-mpid="video_submit_click" onclick="location.href='/kairos/list/stream'">提交</button>
        <script>
          const input = document.querySelector("input");
          input.__reactFiber$test = {memoizedProps:{options:{maxUploadNumber:${saved ? 4 : 100}}},
            return:{memoizedProps:{value:{video_num:${saved},video_remain_num:${13 - saved}}}}};
          input.onchange = async () => {
            await window.recordSelection(input.files.length);
            for (const [offset,file] of Array.from(input.files).entries()) {
              rows.insertAdjacentHTML('beforeend','<section data-g-index="'+(${saved}+offset+1)+'"><header>上传成功</header>'
                +'<label data-field-name="video.video_title"><input value="'+file.name.slice(0,-4)+'"></label></section>');
            }
          };
        </script>` });
    });
    await page.goto(`https://huolong.test${uploadUrl}`);
    await uploadTencentHuolongEpisodePages(page, {
      count: files.length,
      async prepare(start, end) {
        assert.equal(start, saved, "later files are prepared only after the prior batch is verified");
        requested.push([start, end]);
        return files.slice(start, end);
      },
    }, {});
    assert.deepEqual(requested, [[0, 6], [6, 10], [10, 13]]);
    assert.equal(saved, 13);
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

test("uploads every task document to its own field, including sequential single-file selections", async () => {
  const page = await browser.newPage();
  const dir = await mkdtemp(path.join(tmpdir(), "huolong-documents-"));
  try {
    const files = ["ai.pdf", "rights.pdf", "rights-extra.pdf"].map(name => path.join(dir, name));
    await Promise.all(files.map(file => writeFile(file, "%PDF-1.7")));
    await page.setContent(`
      <div data-field-name="cp_statement"><input type="checkbox"></div>
      <div data-field-name="ai_creation_declaration"><input type="file" multiple></div>
      <div data-field-name="personal_commitment_letter_file"><input type="file"></div>
      <script>document.onchange = e => {
        for (const file of e.target.files || []) {
          const item = document.createElement('span');
          item.textContent = file.name;
          e.target.parentElement.append(item);
        }
      }</script>`);
    await fillTencentHuolongAiCreationDeclaration(page, {}, files.slice(0, 1));
    await fillTencentHuolongNonInfringementCommitment(page, {}, files.slice(1));
    assert.deepEqual(await page.locator('[data-field-name="ai_creation_declaration"] span').allTextContents(), ["ai.pdf"]);
    assert.deepEqual(await page.locator('[data-field-name="personal_commitment_letter_file"] span').allTextContents(), ["rights.pdf", "rights-extra.pdf"]);
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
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

test("uses the visible theme list when it is already open", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<div data-field-name="micro_comic_theme"><div class="_select_test" data-value="">
      <div class="_input_test" onclick="window.triggerClicks++">请选择</div>
      <div class="_optionList_test"><div data-value="123134904">都市</div></div>
      </div></div><script>
      window.triggerClicks=0;
      document.querySelector('[data-value="123134904"]').onclick=()=>{
        document.querySelector('._select_test').dataset.value='123134904';
        document.querySelector('._input_test').textContent='都市';
        document.querySelector('._optionList_test').hidden=true;
      };</script>`);
    await chooseTheme(page, "都市", {});
    assert.equal(await page.evaluate(() => (window as any).triggerClicks), 0);
    assert.equal(await page.locator("._select_test").getAttribute("data-value"), "123134904");
  } finally { await page.close(); }
});

test("preserves the creation form when Tencent has not acknowledged the new album", async () => {
  const page = await browser.newPage();
  let loads = 0;
  try {
    await page.route("https://mp.v.qq.com/kairos/album/create", route => {
      loads++;
      return route.fulfill({ contentType: "text/html", body: '<input id="title" value="">' });
    });
    await page.goto("https://mp.v.qq.com/kairos/album/create");
    await page.locator("#title").fill("老焊工的坏规矩");
    await assert.rejects(ensureTencentHuolongVideoUploadStep(page, {}, 20), /ALBUM_SUBMIT_UNCONFIRMED/);
    assert.equal(loads, 1);
    assert.equal(await page.locator("#title").inputValue(), "老焊工的坏规矩");
  } finally { await page.close(); }
});

test("opens the acknowledged album uploader when Tencent does not redirect after creation", async () => {
  const page = await browser.newPage();
  try {
    await page.route("https://access.v.qq.com/**", route => route.fulfill({
      contentType: "application/json", headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ ret: 0, data: { cid: "bound-album" } }),
    }));
    await page.route("https://mp.v.qq.com/**", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: route.request().url().includes("/create")
        ? `<button dt-mpid="form_submit_click" onclick="fetch('https://access.v.qq.com/trpc.creator_center.cover_cooperation.CoverManagement/CreateCover',{method:'POST'})">提交</button>`
        : '<input type="file" id="VideoUploader-UploadButton" multiple>',
    }));
    await page.goto("https://mp.v.qq.com/kairos/album/create");
    await submitAndOpenVideoStep(page, {});
    const landed = new URL(page.url());
    assert.equal(landed.pathname, "/kairos/publish/cid/vid");
    assert.equal(landed.searchParams.get("cid"), "bound-album");
    assert.equal(landed.searchParams.get("batch"), "1");
  } finally { await page.close(); }
});

test("retains the native uploader CID if the wizard returns to create before the control mounts", async () => {
  const page = await browser.newPage();
  let submissions = 0;
  try {
    await page.route("https://mp.v.qq.com/**", route => {
      const creating = route.request().url().endsWith("/album/create");
      if (creating) submissions++;
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: creating
        ? `<input value="一杯茶，半城风"><button dt-mpid="form_submit_click" onclick="
             history.pushState({}, '', '/kairos/publish/cid/vid?batch=1&cid=task53-test');
             setTimeout(()=>history.replaceState({}, '', '/kairos/album/create'), 1500);
           ">提交并添加视频</button>`
        : '<input id="VideoUploader-UploadButton" type="file">' });
    });
    await page.goto("https://mp.v.qq.com/kairos/album/create");
    await submitAndOpenVideoStep(page, {});
    assert.equal(new URL(page.url()).searchParams.get("cid"), "task53-test");
    assert.equal(await page.locator("#VideoUploader-UploadButton").count(), 1);
    assert.equal(submissions, 1);
  } finally { await page.close(); }
});

test("reports a Tencent contract preview rejection before waiting for CreateCover", async () => {
  const page = await browser.newPage();
  try {
    await page.route("https://mp.v.qq.com/**", route => route.request().method() === "POST"
      ? route.fulfill({ json: { ret: 1, msg: "合同预览失败" } })
      : route.fulfill({ contentType: "text/html", body:
        `<button dt-mpid="form_submit_click" onclick="fetch('/trpc.creator_center.cover_cooperation.CoverManagement/PreviewCidContract',{method:'POST'})">Submit</button>` }));
    await page.goto("https://mp.v.qq.com/kairos/album/create");
    await assert.rejects(submitAndOpenVideoStep(page, {}), /ALBUM_SUBMIT_FAILED: 合同预览接口.*合同预览失败/);
    assert.equal(new URL(page.url()).pathname, "/kairos/album/create");
  } finally { await page.close(); }
});

test("confirms a late contract before waiting for the album number", async () => {
  const page = await browser.newPage();
  let creates = 0;
  try {
    await page.route("https://mp.v.qq.com/**", route => {
      if (route.request().url().endsWith("/CreateCover")) {
        creates++;
        return route.fulfill({ json: { ret: 0, data: { cid: "late-contract" } } });
      }
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: route.request().url().includes("/album/create")
        ? `<button dt-mpid="form_submit_click" onclick="setTimeout(()=>contract.hidden=false,8500)">提交并添加视频</button>
           <div role="dialog" id="contract" hidden>确认合同
             <label><input type="checkbox" onchange="approve.disabled=!this.checked">同意</label>
             <button disabled id="approve" onclick="contract.hidden=true;fetch('/trpc.creator_center.cover_cooperation.CoverManagement/CreateCover',{method:'POST'})">确认</button>
           </div>`
        : '<input type="file" id="VideoUploader-UploadButton">' });
    });
    await page.goto("https://mp.v.qq.com/kairos/album/create");
    await submitAndOpenVideoStep(page, {});
    assert.equal(new URL(page.url()).searchParams.get("cid"), "late-contract");
    assert.equal(creates, 1);
  } finally { await page.close(); }
});

test("keeps an intermediate form intact and accepts a late native redirect without a receipt", async () => {
  const page = await browser.newPage();
  let loads = 0;
  try {
    await page.route("https://mp.v.qq.com/**", route => {
      loads++;
      return route.fulfill({ contentType: "text/html", body: '<input type="file" id="VideoUploader-UploadButton"><input id="title">' });
    });
    await page.goto("https://mp.v.qq.com/kairos/album/create/");
    await page.locator("#title").fill("老焊工的坏规矩");
    await assert.rejects(ensureTencentHuolongVideoUploadStep(page, {}, 20), /ALBUM_SUBMIT_UNCONFIRMED/);
    assert.equal(await page.locator("#title").inputValue(), "老焊工的坏规矩");
    const transition = ensureTencentHuolongVideoUploadStep(page, {}, 3000);
    await page.waitForTimeout(350);
    await page.evaluate(() => history.pushState({}, "", "/kairos/publish/cid/vid?batch=1&cid=from-redirect"));
    await transition;
    assert.equal(loads, 1);
  } finally { await page.close(); }
});

test("refreshes once when the post-contract video step stays blank", async () => {
  const page = await browser.newPage();
  let loadCount = 0;
  try {
    await page.route("https://mp.v.qq.com/kairos/publish/**", async (route) => {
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
                    '<input id="VideoUploader-UploadButton" type="file" accept="video/mp4">';
                });
              </script>
            </body></html>`,
      });
    });
    await page.goto("https://mp.v.qq.com/kairos/publish/cid/vid?batch=1&cid=fixture");

    await ensureTencentHuolongVideoUploadStep(page, {}, 100);

    assert.equal(loadCount, 2);
    assert.equal(await page.locator("#VideoUploader-UploadButton").count(), 1);
  } finally {
    await page.close();
  }
});

test("50009 rebuilds just the named episode and reselects only the unsaved batch once", async () => {
  const { uploadTencentHuolongEpisodePages } = await import("../../src/automation/publish-runner.js");
  const context = await browser.newContext();
  const page = await context.newPage();
  const directory = await mkdtemp(path.join(tmpdir(), "huolong-retry-"));
  const files = [1, 2].map(i => path.join(directory, `测试-第${i}集.mp4`));
  const replacement = path.join(directory, "修复-第2集.mp4");
  const selections: string[][] = [];
  let submits = 0;
  try {
    await Promise.all([...files, replacement].map(file => writeFile(file, "test")));
    await page.exposeFunction("recordFiles", (names: string[]) => selections.push(names));
    await context.route("https://mp.v.qq.com/**", route => {
      const request = route.request();
      if (request.method() === "POST") {
        submits++;
        return route.fulfill({ json: submits === 1 ? { code: 50009, msg: "《测试-第2集》转码失败，请检查视频源是否异常" } : { code: 0 } });
      }
      if (new URL(request.url()).pathname === "/kairos/list/retry") {
        return route.fulfill({ contentType: "text/html; charset=utf-8", body: `专辑正片数：${submits === 1 ? 0 : 2}/2` });
      }
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: `
        <input id="VideoUploader-UploadButton" type="file" multiple><div id="rows"></div>
        <button dt-mpid="video_submit_click" onclick="submitBatch()">提交</button>
        <script>
          const input = document.querySelector("input");
          input.__reactFiber$test = {memoizedProps:{options:{maxUploadNumber:2},value:{video_num:0,video_remain_num:2}}};
          input.onchange = async () => {
            await window.recordFiles(Array.from(input.files, file => file.name));
            for (const [i,file] of Array.from(input.files).entries()) {
              rows.insertAdjacentHTML('beforeend','<section data-g-index="'+(i+1)+'"><header>上传成功</header>'
                +'<label data-field-name="video.video_title"><input value="'+file.name.slice(0,-4)+'"></label></section>');
            }
          };
          async function submitBatch() {
            const r = await fetch('/trpc.creator_center.backend.VideoFusion/BatchSubmitVideo',{method:'POST'});
            if (!(await r.json()).code) location.href='/kairos/list/retry';
          }
        </script>` });
    });
    await page.goto("https://mp.v.qq.com/kairos/publish/cid/vid?batch=1&cid=retry");
    await uploadTencentHuolongEpisodePages(page, {
      count: 2, prepare: async () => files,
      async rebuild(episode, file) {
        assert.equal(episode, 2);
        assert.equal(file, files[1]);
        return replacement;
      },
    }, {});
    assert.deepEqual(selections, [["测试-第1集.mp4", "测试-第2集.mp4"], ["测试-第1集.mp4", "修复-第2集.mp4"]]);
    assert.equal(submits, 2);
  } finally {
    await context.close();
    await rm(directory, { recursive: true, force: true });
  }
});
