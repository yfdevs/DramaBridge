// oxlint-disable typescript/no-floating-promises
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import sharp from "sharp";
import path from "node:path";
import { TAOBAO_DRAMA_FIXED_FIELDS } from "../../src/shared/constants.js";
import { taobaoEpisodeBatchPagePlan } from "../../src/shared/constants.js";
import { requestTaobaoMtop, verifyTaobaoCollectionSession } from "../../src/api/collection-list.js";
import { parseCollectionReceipt, submitTaobaoCollection } from "../../src/automation/collection-submit.js";
import { waitForTaobaoPage } from "../../src/automation/browser-session.js";

const workspaceRoot = path.resolve(import.meta.dirname, "../../../../");
process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(workspaceRoot, ".cache/playwright-browsers");

const [{ chromium }, { fillAndCreateTaobaoCollection, selectFieldValue, selectTaobaoDramaCollectionTags, uploadTaobaoCollectionCover, uploadTaobaoCostConfigMaterial }] = await Promise.all([
  import("playwright"),
  import("../../src/automation/collection.js"),
]);

const browserCacheDir = path.join(workspaceRoot, ".cache/playwright-browsers");
const cachedChromiumDirectory = (await readdir(browserCacheDir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
  .sort((left, right) => Number(right.name.split("-")[1]) - Number(left.name.split("-")[1]))[0];
assert.ok(cachedChromiumDirectory, "未找到仓库共享的 Chromium 测试浏览器");

const browser = await chromium.launch({
  headless: true,
  executablePath: path.join(
    browserCacheDir,
    cachedChromiumDirectory.name,
    "chrome-win64/chrome.exe",
  ),
});

after(async () => {
  await browser.close();
});

test("selects current filing radios and accepts auto-selected disabled AI production cost", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <div class="next-form-item"><label>备案类型</label><div>
        <label class="next-radio-wrapper"><span><input id="apply" type="radio" name="filing"></span><span>平台备案申请</span></label>
        <label class="next-radio-wrapper"><span><input type="radio" name="filing"></span><span>已有备案号报备</span></label>
      </div></div>
      <div class="next-form-item"><label>制作成本</label><div>
        <label class="next-radio-wrapper"><span><input id="cost" type="radio" checked disabled></span><span>30万以下</span></label>
      </div></div>
    `);
    assert.equal(TAOBAO_DRAMA_FIXED_FIELDS.filingType, "平台备案申请");
    await selectFieldValue(page, ["备案类型"], TAOBAO_DRAMA_FIXED_FIELDS.filingType);
    await selectFieldValue(page, ["制作成本"], TAOBAO_DRAMA_FIXED_FIELDS.productionCost);
    assert.equal(await page.locator("#apply").isChecked(), true);
    assert.equal(await page.locator("#cost").isChecked(), true);
  } finally { await page.close(); }
});

test("waits for asynchronously mounted collection dropdown options", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <div class="next-form-item"><label>备案类型</label><button id="trigger">请选择</button></div>
      <script>
        trigger.onclick = () => setTimeout(() => {
          const option = document.createElement('div');
          option.setAttribute('role', 'option');
          option.textContent = '平台备案申请';
          option.onclick = () => { trigger.textContent = option.textContent; option.remove(); };
          document.body.append(option);
        }, 700);
      </script>
    `);
    await selectFieldValue(page, ["备案类型"], "平台备案申请");
    assert.equal(await page.locator("#trigger").innerText(), "平台备案申请");
  } finally { await page.close(); }
});

const verifiedPlan = { collectionId: "123", title: "新版备案验证", episodeCount: 3, uploadedEpisodeNumbers: [], missingEpisodeNumbers: [1, 2, 3] };

for (const prefix of ["next", "tbd"]) {
  test(`creates with the ${prefix} filing form and keeps the page through the submit settle period`, { timeout: 25_000 }, async () => {
    const page = await browser.newPage();
    const field = (label: string, control: string) => `<div class="${prefix}-form-item"><label>${label}</label>${control}</div>`;
    const radio = (label: string, text: string, id: string) => field(label,
      `<label class="next-radio-wrapper"><input id="${id}" type="radio"><span>${text}</span></label>`);
    const pixel = "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
    const checkpoints: { state: string; at: number }[] = [];
    try {
      await page.setContent([
        field("合集名称", '<input id="title">'),
        radio("合集类型", "短剧合集", "type"), radio("短剧类型", "AI动漫短剧", "ai"),
        radio("付费方式", "免费", "free"), field("短剧标签", '<button>选择</button>'),
        radio("是否完结", "已完结", "complete"), radio("观看受众", "男", "audience"),
        field("合集封面", '<input id="cover" type="file"><img id="cover-preview" hidden>'),
        radio("备案类型", "平台备案申请", "filing"),
        field("制作成本", '<label class="next-radio-wrapper"><input id="cost" type="radio" disabled><span>30万以下</span></label>'),
        ...["制作机构", "制片人", "导演", "编剧", "主要演员", "集数", "集均时长(分钟)"].map((label, i) => field(label, `<input id="text-${i}">`)),
        field("内容概要最低内容要求100字以上", '<textarea id="summary"></textarea>'),
        field("成本配置材料", '<input id="proof" type="file"><div class="poster--test"><img id="proof-preview" hidden></div>'),
        '<div id="guaranteePlanType"><label><input id="plan" type="radio">暂不参与</label></div>',
        '<button id="create">确认创建</button><p id="success" hidden>合集创建成功</p>',
        '<div role="dialog" id="crop" hidden><p>裁剪图片</p><canvas></canvas><button id="crop-confirm">确定</button></div>',
        `<script>
          const byId = id => document.getElementById(id);
          byId('filing').onchange = () => { byId('cost').checked = true; };
          byId('cover').onchange = () => { byId('crop').hidden = false; };
          byId('crop-confirm').onclick = () => {
            byId('crop').hidden = true; byId('cover-preview').src = '${pixel}'; byId('cover-preview').hidden = false;
          };
          byId('proof').onchange = () => { byId('proof-preview').src = '${pixel}'; byId('proof-preview').hidden = false; };
          window.submitCount = 0;
          byId('create').onclick = () => {
            window.submitCount++;
            if (!byId('filing').checked || !byId('cost').checked || !byId('plan').checked) throw Error('Incomplete filing');
            byId('success').hidden = false;
          };
        </script>`,
      ].join(""));
      const summary = "新剧简介。".repeat(25);
      await fillAndCreateTaobaoCollection(page, {
        title: "新版备案验证", summary, episodeCount: 3, shortDramaType: "AI动漫短剧", shortDramaTags: [], audience: "男",
        mainActors: prefix === "next" ? "程远、林悦" : "  ",
      }, path.join(workspaceRoot, "public/taobao.png"), path.join(workspaceRoot, "public/taobao.png"), {
        onSubmitCheckpoint: checkpoint => { checkpoints.push({ state: checkpoint.state, at: Date.now() }); },
      }, async () => verifiedPlan);
      assert.equal(await page.evaluate("window.submitCount"), 1);
      assert.equal(await page.locator("#text-0").inputValue(), "明星说（北京）科技有限公司");
      assert.equal(await page.locator("#text-4").inputValue(), prefix === "next" ? "程远、林悦" : "杨爱平");
      assert.equal(await page.locator("#text-5").inputValue(), "3");
      assert.equal(await page.locator("#summary").inputValue(), summary);
      assert.deepEqual(checkpoints.map(c => c.state), ["submitting", "confirmed"]);
      assert.ok(checkpoints[1]!.at - checkpoints[0]!.at >= 10_000);
      assert.equal(page.isClosed(), false);
    } finally { await page.close(); }
  });
}

test("keeps one homepage and one task tab through creation and all 235-episode batches", async () => {
  const context = await browser.newContext();
  const documentPaths: string[] = [];
  try {
    await context.route("https://creator.guanghe.taobao.com/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      documentPaths.push(pathname);
      await route.fulfill({ contentType: "text/html; charset=utf-8", body: pathname.endsWith("collect-create")
        ? '<p>合集类型</p><button>创建合集</button>'
        : pathname.endsWith("batch-publish")
          ? '<p>上传视频</p><input type="file" accept="video/mp4"><textarea id="queue"></textarea>'
          : '<p>淘宝光合平台 合集管理</p>',
      });
    });
    const home = await context.newPage();
    await waitForTaobaoPage(home, "home", {});
    const homeUrl = home.url();
    const task = await context.newPage();
    await waitForTaobaoPage(task, "collection", {});
    await waitForTaobaoPage(task, "batch", {});
    for (const range of taobaoEpisodeBatchPagePlan(235)) {
      if (range.navigateToBatchPage) await waitForTaobaoPage(task, "batch", {}, { fresh: true });
      assert.equal(await task.locator("#queue").inputValue(), "", "previous upload queue must be cleared");
      await task.locator("#queue").fill(`${range.start}-${range.end}`);
      assert.equal(context.pages().length, 2);
      assert.equal(home.url(), homeUrl);
    }
    assert.deepEqual(documentPaths, [
      "/page/unify/collection", "/page/unify/collect-create",
      "/page/unify/creation-tool/batch-publish",
      "/page/unify/creation-tool/batch-publish",
      "/page/unify/creation-tool/batch-publish",
    ]);
  } finally { await context.close(); }
});

test("lets a client login redirect finish without repeated navigation", async () => {
  const context = await browser.newContext();
  let createRequests = 0;
  let loginRequests = 0;
  try {
    await context.route("https://creator.guanghe.taobao.com/**", async (route) => {
      createRequests += 1;
      await route.fulfill({ contentType: "text/html; charset=utf-8", body: createRequests === 1
        ? '<script>location.replace("https://login.taobao.com/login.htm")</script>'
        : '<p>合集类型</p><button>创建合集</button>',
      });
    });
    await context.route("https://login.taobao.com/**", async (route) => {
      loginRequests += 1;
      await route.fulfill({ contentType: "text/html; charset=utf-8", body: '<p>手机扫码登录</p>' });
    });
    const page = await context.newPage();
    const waiting = waitForTaobaoPage(page, "collection", {});
    const completed = assert.doesNotReject(waiting);
    await page.getByText("手机扫码登录").waitFor();
    assert.equal(loginRequests, 1);
    await page.goto("https://creator.guanghe.taobao.com/page/unify/collect-create");
    await completed;
    assert.equal(createRequests, 2);
    assert.equal(loginRequests, 1);
    assert.equal(context.pages().length, 1);
  } finally { await context.close(); }
});

test("accepts creator-domain redirects for home, collection and batch pages", { timeout: 20_000 }, async () => {
  const context = await browser.newContext();
  const redirectedPaths: string[] = [];
  try {
    await context.route("**/*", (route) => route.abort());
    await context.route("https://creator.guanghe.taobao.com/**", async (route) => {
      const url = new URL(route.request().url());
      redirectedPaths.push(url.pathname);
      url.hostname = "creator.tiancheng.taobao.com";
      await route.fulfill({ contentType: "text/html; charset=utf-8", body:
        `<script>location.replace(${JSON.stringify(url.href)})</script>`,
      });
    });
    await context.route("https://creator.tiancheng.taobao.com/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      await route.fulfill({ contentType: "text/html; charset=utf-8", body: pathname.endsWith("collect-create")
        ? '<p>合集类型</p><button>创建合集</button>'
        : pathname.endsWith("batch-publish")
          ? '<p>上传视频</p><input type="file" accept="video/mp4">'
          : '<p>淘宝工作台</p>',
      });
    });
    const page = await context.newPage();
    for (const target of ["home", "collection", "batch"] as const) {
      await waitForTaobaoPage(page, target, {});
      assert.equal(new URL(page.url()).hostname, "creator.tiancheng.taobao.com");
    }
    await waitForTaobaoPage(page, "batch", {}, { fresh: true });
    assert.deepEqual(redirectedPaths, [
      "/page/unify/collection", "/page/unify/collect-create",
      "/page/unify/creation-tool/batch-publish", "/page/unify/creation-tool/batch-publish",
    ]);
  } finally { await context.close(); }
});

test("uses Yang Aiping for Taobao collection people fields", () => {
  assert.equal(TAOBAO_DRAMA_FIXED_FIELDS.producerName, "杨爱平");
  assert.equal(TAOBAO_DRAMA_FIXED_FIELDS.directorName, "杨爱平");
  assert.equal(TAOBAO_DRAMA_FIXED_FIELDS.scriptwriterName, "杨爱平");
  assert.equal(TAOBAO_DRAMA_FIXED_FIELDS.mainActors, "杨爱平");
  assert.equal(TAOBAO_DRAMA_FIXED_FIELDS.productionCompany, "明星说（北京）科技有限公司");
});

test("reads business status separately from transport success", () => {
  assert.deepEqual(parseCollectionReceipt('cb({"ret":["SUCCESS::ok"],"data":{"fail":false,"model":"123"}})'), { id: "123" });
  assert.deepEqual(parseCollectionReceipt('{"data":{"model":{"collectionId":123}}}'), { id: "123" });
  assert.deepEqual(parseCollectionReceipt('{"ret":["SUCCESS::ok"],"data":{"fail":true,"errorMsg":"备案材料不全"}}'), { rejection: "备案材料不全" });
  assert.equal(parseCollectionReceipt('{"ret":["FAIL_SYS_TOKEN_EXPIRED::expired"]}').rejection, undefined);
  assert.equal(parseCollectionReceipt('{"ret":["SUCCESS::ok"],"data":{"model":true}}').id, undefined);
});

test("fills a Fusion Next textbox without mistaking its label wrapper for the form item", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <div class="next-form-item">
        <div class="next-form-item-label">
          <label for="collection-title" required>
            <span>合集名称<span class="sub-label--test">最低内容要求2字以上</span></span>
          </label>
        </div>
        <div class="next-form-item-control"><input id="collection-title"></div>
      </div>
    `);

    await assert.rejects(
      fillAndCreateTaobaoCollection(page, {
        title: "测试短剧",
        summary: "测试简介",
        episodeCount: 1,
        shortDramaType: "AI动漫短剧",
        shortDramaTags: ["3D漫"],
        audience: "男",
      }, "unused-cover.jpg", "unused-cost.png", {}, async () => assert.fail()),
      /TAOBAO_DRAMA_FIELD_NOT_FOUND: labels=合集类型/u,
    );
    assert.equal(await page.locator("#collection-title").inputValue(), "测试短剧");
  } finally {
    await page.close();
  }
});

for (const revision of ["fusion", "tbd"] as const) {
  test(`selects Taobao dialog tags and confirms the ${revision} dialog`, async () => {
    const page = await browser.newPage();
    const current = revision === "tbd";
    try {
      await page.setContent(`
        <div class="${current ? "tbd" : "next"}-form-item">
          <div class="${current ? "tbd" : "next"}-form-item-label"><label>${current ? '短剧标签<span aria-hidden="true">*</span>' : '* 短剧标签'}</label></div>
          <div id="tag-control" class="next-form-item-control"><button id="open-tags">选择</button></div>
        </div>
        <div id="tag-dialog" ${current ? 'role="dialog" aria-label="选择短剧标签"' : ''} class="${current ? "tbd-modal" : "next-dialog"}" style="display:none">
          <div class="next-dialog-body next-dialog-body-no-footer">
            <div class="dialog-content--JWBAZGEV">
              <div class="dialog-group--HcUEaeJM">
                <div class="dialog-group-title--GMghXWn5">短剧内容类型</div>
                <div class="dialog-tags--cfPFid8I">
                  <div class="dialog-tag--oTkYljha"><span class="dialog-tag-label--rFX9pBVn">AI动漫解说漫</span></div>
                  <div class="dialog-tag--oTkYljha"><span class="dialog-tag-label--rFX9pBVn">3D漫</span></div>
                </div>
              </div>
              <div class="dialog-group--HcUEaeJM">
                <div class="dialog-group-title--GMghXWn5">核心情节</div>
                <div class="dialog-tags--cfPFid8I">
                  <div class="dialog-tag--oTkYljha"><span class="dialog-tag-label--rFX9pBVn">逆袭</span></div>
                </div>
              </div>
            </div>
          </div>
          <div class="dialog-footer--g6YvQEOY"><button id="confirm-tags" class="${current ? "tbd-btn" : "dialog-confirm-btn--nqH0_iMG"}">${current ? "确 认" : "确认"}</button></div>
        </div>
        <script>
          const dialog = document.querySelector('#tag-dialog');
          const selected = new Set();
          document.querySelector('#open-tags').addEventListener('click', () => {
            setTimeout(() => dialog.style.display = 'block', 700);
          });
          document.querySelectorAll('[class*="dialog-tag--"]').forEach((tag) => tag.addEventListener('click', () => {
            selected.add(tag.textContent.trim());
            tag.classList.add('selected');
          }));
          document.querySelector('#confirm-tags').addEventListener('click', () => {
            const control = document.querySelector('#tag-control');
            selected.forEach((value) => {
              const chip = document.createElement('span');
              chip.className = 'selection-item';
              chip.textContent = value;
              control.appendChild(chip);
            });
            dialog.style.display = 'none';
          });
        </script>
      `);

      await selectTaobaoDramaCollectionTags(page, ["AI动漫解说漫", "逆袭"]);

      assert.equal(await page.locator("#tag-dialog").isVisible(), false);
      assert.deepEqual(await page.locator("#tag-control .selection-item").allInnerTexts(), ["AI动漫解说漫", "逆袭"]);
      await selectTaobaoDramaCollectionTags(page, ["AI动漫解说漫", "逆袭"]);
      assert.equal(await page.locator("#tag-dialog").isVisible(), false, "already selected tags must not reopen the picker");
    } finally {
      await page.close();
    }
  });
}

for (const prefix of ["next", "tbd"]) {
  test(`uploads a collection cover through ${prefix} image space and confirms the delayed crop dialog`, async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`
        <div class="${prefix}-form-item">
          <div class="${prefix}-form-item-label"><label>* 封面 <button id="cover-spec" type="button">查看封面规范</button></label></div>
          <div id="cover-control" class="next-form-item-control"><button id="open-cover">${prefix === "tbd" ? "点击上传合集封面" : "添加封面"}</button></div>
        </div>
        <div id="media-dialog" role="dialog" class="next-dialog" style="display:none">
          <h2>选择图片</h2>
          <div class="media-operation">
            <button type="button">上传新图片</button>
            <input id="cover-file" type="file" hidden multiple accept="image/*">
          </div>
          <button id="apply-cover" type="button">确认</button>
        </div>
        <div id="crop-dialog" role="dialog" class="next-dialog speedster-image-space-dialog" style="display:none">
          <div class="next-dialog-header">裁剪图片</div>
          <div class="next-dialog-body"><canvas width="307" height="439"></canvas></div>
          <div class="next-dialog-footer"><button id="confirm-crop" type="button">确定</button></div>
        </div>
        <script>
          const mediaDialog = document.querySelector('#media-dialog');
          const cropDialog = document.querySelector('#crop-dialog');
          window.specClicks = 0;
          document.querySelector('#cover-spec').onclick = () => window.specClicks++;
          document.querySelector('#open-cover').addEventListener('click', () => {
            mediaDialog.style.display = 'block';
          });
          document.querySelector('#cover-file').addEventListener('change', () => {
            setTimeout(() => cropDialog.style.display = 'block', 700);
          });
          document.querySelector('#confirm-crop').addEventListener('click', () => {
            cropDialog.style.display = 'none';
          });
          document.querySelector('#apply-cover').addEventListener('click', () => {
            mediaDialog.style.display = 'none';
            const preview = document.createElement('img');
            preview.id = 'cover-preview';
            preview.src = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
            document.querySelector('#cover-control').appendChild(preview);
          });
        </script>
      `);

      await uploadTaobaoCollectionCover(page, path.join(workspaceRoot, "public/taobao.png"));

      assert.equal(await page.locator("#media-dialog").isVisible(), false);
      assert.equal(await page.locator("#crop-dialog").isVisible(), false);
      assert.equal(await page.locator("#cover-file").evaluate((element: HTMLInputElement) => element.files?.length), 1);
      assert.equal(await page.locator("#cover-preview").isVisible(), true);
      assert.equal(await page.evaluate(() => (window as unknown as { specClicks: number }).specClicks), 0);
    } finally {
      await page.close();
    }
  });
}

for (const mode of ["auto-animation", "auto-delayed-preview", "manual-spaced-confirm", "picker-error"] as const) {
  test(`handles cover apply state: ${mode}`, { timeout: 12_000 }, async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`
        <div class="tbd-form-item"><label>合集封面</label>
          <button id="open">点击上传合集封面</button>
          <img id="preview" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=#old">
        </div>
        <div id="picker" role="dialog" hidden><button>上传新图片</button><input type="file">
          <button id="apply">确 认</button>
        </div>
        <div id="crop" role="dialog" hidden><h2>裁剪图片</h2><canvas></canvas><button id="confirm">确定</button></div>
        <div id="mask" class="tbd-modal-wrap" hidden style="position:fixed;inset:0;z-index:100;background:#fff8"></div>
        <script>
          const byId = id => document.getElementById(id);
          window.applyClicks = 0;
          byId('open').onclick = () => byId('picker').hidden = false;
          byId('picker').querySelector('input').onchange = () => byId('crop').hidden = false;
          const fillPreview = () => byId('preview').src = byId('preview').src.replace('#old', '#new');
          byId('confirm').onclick = () => {
            byId('crop').hidden = true;
            if ('${mode}' === 'manual-spaced-confirm') return;
            byId('mask').hidden = false;
            if ('${mode}' === 'picker-error') {
              setTimeout(() => {
                const error = document.createElement('p'); error.textContent = '获取图片信息失败';
                byId('picker').append(error);
              }, 200);
              return;
            }
            setTimeout(() => {
              byId('picker').hidden = true; byId('mask').hidden = true;
              setTimeout(fillPreview, '${mode}' === 'auto-delayed-preview' ? 500 : 0);
            }, 300);
          };
          byId('apply').onclick = () => {
            window.applyClicks++; byId('picker').hidden = true;
            setTimeout(fillPreview, 300);
          };
        </script>
      `);
      await page.locator('#preview').evaluate((image: HTMLImageElement) => image.decode());
      const startedAt = Date.now();
      if (mode === "picker-error") {
        await assert.rejects(uploadTaobaoCollectionCover(page, path.join(workspaceRoot, "public/taobao.png")),
          /TAOBAO_DRAMA_COVER_IMAGE_INFO_FAILED:.*获取图片信息失败/);
        assert.match(await page.locator('#preview').getAttribute('src') ?? '', /#old$/);
      } else {
        await uploadTaobaoCollectionCover(page, path.join(workspaceRoot, "public/taobao.png"));
        assert.match(await page.locator('#preview').getAttribute('src') ?? '', /#new$/,
          "the previous visible cover must not count as a successful replacement");
        assert.equal(await page.locator('#preview').evaluate((image: HTMLImageElement) => image.naturalWidth), 1);
      }
      assert.equal(await page.evaluate(() => (window as unknown as { applyClicks: number }).applyClicks),
        mode === "manual-spaced-confirm" ? 1 : 0);
      assert.ok(Date.now() - startedAt < 5_000, "auto-close must not get stuck clicking a vanished confirmation");
    } finally { await page.close(); }
  });
}

for (const width of [1080, 1440]) {
  test(`handles real-image crop rounding at width ${width} without silently waiting`, { timeout: 12_000 }, async () => {
    const page = await browser.newPage();
    const directory = await mkdtemp(path.join(os.tmpdir(), "taobao-cover-crop-"));
    const file = path.join(directory, "cover.jpg");
    try {
      await sharp({ create: { width, height: width * 4 / 3, channels: 3, background: "orange" } }).jpeg().toFile(file);
      await page.setContent(`
        <div class="tbd-form-item">
          <div class="tbd-form-item-label"><label>合集封面 <button id="spec">查看封面规范</button></label></div>
          <button id="open">点击上传合集封面</button><img id="preview" hidden>
        </div>
        <div id="picker" class="tbd-modal" role="dialog" hidden><button>上传新图片</button><input type="file"></div>
        <div id="crop" class="next-dialog" role="dialog" hidden><h2>裁剪图片</h2><canvas></canvas><button id="confirm">确定</button></div>
        <script>
          const byId = id => document.getElementById(id);
          window.specClicks = 0;
          byId('spec').onclick = () => window.specClicks++;
          byId('open').onclick = () => byId('picker').hidden = false;
          const image = new Image();
          byId('picker').querySelector('input').onchange = event => {
            image.onload = () => byId('crop').hidden = false;
            image.src = URL.createObjectURL(event.target.files[0]);
          };
          byId('confirm').onclick = () => {
            if (Math.floor(image.naturalWidth * 0.999) < 1080 || Math.floor(image.naturalHeight * 0.999) < 1440) {
              const error = document.createElement('div'); error.setAttribute('role', 'alert');
              error.textContent = '裁剪后图片尺寸不能小于 1080×1440，请重新裁剪'; document.body.append(error);
            } else {
              byId('crop').hidden = true; byId('picker').hidden = true;
              byId('preview').src = image.src; byId('preview').hidden = false;
            }
          };
        </script>
      `);
      const startedAt = Date.now();
      if (width === 1080) {
        await assert.rejects(uploadTaobaoCollectionCover(page, file), /TAOBAO_DRAMA_COVER_CROP_SIZE_REJECTED:.*1080×1440/);
        assert.equal(await page.locator('#crop').isVisible(), true);
      } else {
        await uploadTaobaoCollectionCover(page, file);
        assert.equal(await page.locator('#crop').isVisible(), false);
        assert.equal(await page.locator('#preview').isVisible(), true);
      }
      assert.ok(Date.now() - startedAt < 5_000, "crop rejection or success must not wait for the 60-second timeout");
      assert.equal(await page.evaluate(() => (window as unknown as { specClicks: number }).specClicks), 0);
    } finally {
      await page.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const persistent of [false, true]) {
  test(`refreshes and refills the form once on a picker error (persistent=${persistent})`, { timeout: 30_000 }, async () => {
    const page = await browser.newPage();
    let loads = 0;
    const field = (label: string, control: string) =>
      `<div class="next-form-item"><label>${label}</label><div class="next-form-item-control">${control}</div></div>`;
    const choice = (label: string, value: string) => field(label, `<input type="radio" aria-label="${value}">`);
    try {
      await page.route("**/image/info", route => route.fulfill({ status: 503, body: "unavailable" }));
      await page.route("**/collect-create*", route => {
        loads++;
        return route.fulfill({ contentType: "text/html; charset=utf-8", body: [
          field("合集名称", '<input id="title">'),
          choice("合集类型", TAOBAO_DRAMA_FIXED_FIELDS.collectionType),
          choice("短剧类型", "AI动漫短剧"), choice("付费方式", TAOBAO_DRAMA_FIXED_FIELDS.paymentMode),
          field("短剧标签", '<button>选择</button>'), choice("是否完结", TAOBAO_DRAMA_FIXED_FIELDS.completionStatus),
          choice("观看受众", "男"), field("封面", '<button id="open">添加封面</button><img id="preview" hidden>'),
          '<button id="create">确认创建</button>',
          '<div role="dialog" id="picker" hidden><button>上传新图片</button><input type="file"></div>',
          '<div role="dialog" id="crop" hidden><span>裁剪图片</span><canvas></canvas><button>确定</button></div>',
          `<script>
            document.querySelector('#create').onclick=()=>sessionStorage.setItem('submitted','true');
            document.querySelector('#open').onclick=()=>picker.hidden=false;
            picker.querySelector('input').onchange=async e=>{
              sessionStorage.setItem('files',(sessionStorage.getItem('files')||'')+e.target.files[0].name+';');
              if (${loads === 1 || persistent}) {
                await fetch('/image/info');
                picker.innerHTML='<h2>选择图片</h2><p>获取图片信息失败，请关闭此页面再次重试</p><button>确认</button>';
              } else { crop.hidden=false; }
            };
            crop.querySelector('button').onclick=()=>{
              crop.hidden=true;picker.hidden=true;preview.hidden=false;
              preview.src='data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
            };
          </script>`,
        ].join("") });
      });
      await page.goto("https://creator.guanghe.taobao.com/page/unify/collect-create");
      await assert.rejects(fillAndCreateTaobaoCollection(page, {
        title: "蹭饭的同事", summary: "简介", episodeCount: 58, shortDramaType: "AI动漫短剧", shortDramaTags: [], audience: "男",
      }, path.join(workspaceRoot, "public/taobao.png"), "", {}, async () => assert.fail()), persistent
        ? /COVER_IMAGE_INFO_FAILED.*获取图片信息失败.*HTTP 503/
        : /FIELD_NOT_FOUND: labels=备案类型/);
      assert.equal(loads, 2);
      assert.equal(await page.locator("#title").inputValue(), "蹭饭的同事");
      assert.equal(await page.evaluate(() => sessionStorage.getItem("files")), "taobao.png;taobao.png;");
      assert.equal(await page.evaluate(() => sessionStorage.getItem("submitted")), null);
      assert.equal(await page.locator("#preview").isVisible(), !persistent);
    } finally { await page.close(); }
  });
}

for (const prefix of ["next", "tbd"]) {
test(`uploads the ${prefix} cost contract through its hidden image input`, async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <div class="${prefix}-form-item next-medium">
        <div class="${prefix}-form-item-label"><label for="costConfigFileKey" required>成本配置材料${prefix === "tbd" ? '<span class="tbd-form-item-required-star" aria-hidden="true">*</span>' : ''}</label></div>
        <div class="next-form-item-control">
          <div class="next-upload"><div role="application" class="next-upload-inner" tabindex="0">
            <input id="costConfigFileKey" type="file" name="file" accept="image/*" aria-hidden="true" style="display:none">
            <div class="wrap--test"><div class="poster--test"></div></div>
          </div></div>
        </div>
      </div>
      <script>
        document.querySelector("#costConfigFileKey").addEventListener("change", () => {
          const preview = document.createElement("img");
          preview.id = "cost-preview";
          preview.src = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
          document.querySelector("${prefix === "tbd" ? ".poster--test" : ".next-upload-inner"}").append(preview);
        });
      </script>
    `);

    await uploadTaobaoCostConfigMaterial(page, path.join(workspaceRoot, "public/taobao.png"));

    assert.equal(
      await page.locator("#costConfigFileKey").evaluate((element: HTMLInputElement) => element.files?.length),
      1,
    );
    assert.equal(await page.locator("#cost-preview").isVisible(), true);
  } finally {
    await page.close();
  }
});
}

for (const scenario of ["renewed", "still-expired", "file-retry", "login-closed", "preview-expired", "silent-rejected"] as const) {
  test(`handles cost material upload rejection: ${scenario}`, { timeout: 12_000 }, async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    let requests = 0;
    let logins = 0;
    try {
      await page.context().route("https://login.taobao.com/**", async route => {
        logins++;
        if (scenario === "login-closed") {
          const login = route.request().frame().page();
          await route.fulfill({ contentType: "text/html", body: "登录" });
          await login.close();
          return;
        }
        return route.fulfill({ contentType: "text/html", body: '<script>setTimeout(()=>location.assign("https://creator.guanghe.taobao.com/page/unify/collection"), 50)</script>' });
      });
      await page.context().route("https://creator.guanghe.taobao.com/page/unify/collection", route =>
        route.fulfill({ contentType: "text/html", body: "<main>Taobao collection</main>" }));
      await page.route("**/h5/mtop.alibaba.ksr.dramarecord.postsignature.get/**", async route => {
        requests++;
        await route.fulfill({ json: { ret: [scenario === "silent-rejected" ? "FAIL_SYS_ILLEGAL_ACCESS::拒绝访问" : scenario === "preview-expired" ? "SUCCESS::成功" : scenario === "file-retry" ? (requests === 1 ? "UPLOAD_FAILED" : "SUCCESS::成功")
          : scenario === "still-expired" || !logins ? "FAIL_SYS_SESSION_EXPIRED::Session过期" : "SUCCESS::成功"] } });
      });
      await page.route("**/h5/mtop.alibaba.ksr.dramarecord.fileurl.get/**", route => route.fulfill({ json: {
        ret: [logins ? "SUCCESS::成功" : "FAIL_SYS_SESSION_EXPIRED::Session过期"],
      } }));
      await page.route("**/fixture", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: `
        <div class="next-form-item"><label>成本配置材料</label>
          <div class="next-upload-inner"><div class="poster--test"></div><input type="file" hidden></div>
          <div class="upload-list"></div><div class="next-form-item-help"></div>
        </div>
        <script>
          window.names=[];
          const error=document.querySelector(".next-form-item-help");
          document.querySelector("input").onchange=async e=>{
            error.textContent="";
            const file=e.target.files[0];
            if (!file) return;
            window.names.push(file.name);
            const res=await fetch("/h5/mtop.alibaba.ksr.dramarecord.postsignature.get/1.0/");
            if (!(await res.json()).ret[0].startsWith("SUCCESS")) {
              // Task 795 showed only the empty control. Ordinary failures can show an inline error.
              if (${scenario === "file-retry"}) error.textContent="上传失败";
            } else {
              if (${scenario === "preview-expired"}) {
                const preview=await fetch('/h5/mtop.alibaba.ksr.dramarecord.fileurl.get/1.0/');
                if (!(await preview.json()).ret[0].startsWith('SUCCESS')) return;
              }
              const img=document.createElement("img");
              img.src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
              document.querySelector(".poster--test").append(img);
            }
          };
        </script>` }));
      await page.goto("https://creator.guanghe.taobao.com/fixture");
      const upload = uploadTaobaoCostConfigMaterial(page, path.join(workspaceRoot, "public/taobao.png"));
      if (scenario === "login-closed" || scenario === "still-expired") await assert.rejects(upload, /COST_MATERIAL_SESSION_EXPIRED.*FAIL_SYS_SESSION_EXPIRED/);
      else if (scenario === "silent-rejected") await assert.rejects(upload, /COST_MATERIAL_UPLOAD_NOT_ACCEPTED.*FAIL_SYS_ILLEGAL_ACCESS/);
      else await upload;
      const expectedAttempts = scenario === "login-closed" ? 1 : 2;
      assert.deepEqual(await page.evaluate("window.names"), Array(expectedAttempts).fill("taobao.png"));
      assert.equal(requests, expectedAttempts);
      assert.equal(logins, scenario === "file-retry" || scenario === "silent-rejected" ? 0 : 1);
      assert.deepEqual(page.context().pages(), [page]);
    } finally { await context.close(); }
  });
}

test("uses the creator SDK for the original read and verifies the same detail before resuming", async t => {
  const context = await browser.newContext(); // No H5 token, as after expiry.
  const reads: unknown[] = [];
  let expired = false;
  try {
    await context.exposeFunction("readFixture", (request: unknown) => {
      reads.push(request);
      return expired ? { ret: ["FAIL_SYS_SESSION_EXPIRED::过期"] } : { ret: ["SUCCESS::OK"], data: { confirmed: true } };
    });
    await context.route("https://creator.guanghe.taobao.com/**", route => route.fulfill({
      contentType: "text/html", body: '<script>window.lib={mtop:{request:async req=>{const r=await window.readFixture(req);if(!r.ret[0].startsWith("SUCCESS"))throw r;return r;}}};</script>',
    }));
    const task = await context.newPage();
    await task.setContent('<input value="草稿">');
    const read = () => requestTaobaoMtop(context, "mtop.taobao.gcm.collection.detail", "2.0", { collectionId: "123" });
    assert.deepEqual(await read(), { confirmed: true });
    await context.addCookies([{ name: "_m_h5_tk", value: "fixture_2999999999999", domain: ".taobao.com", path: "/" }]);
    const direct = t.mock.method(context.request, "get", async () => ({
      ok: () => true, text: async () => 'mtopjsonp1({"ret":["FAIL_SYS_SESSION_EXPIRED::过期"]})',
    }));
    expired = true;
    await assert.rejects(read(), /SESSION_RECOVERY_FAILED.*FAIL_SYS_SESSION_EXPIRED/);
    await assert.rejects(verifyTaobaoCollectionSession(context), /FAIL_SYS_SESSION_EXPIRED/);
    expired = false;
    await verifyTaobaoCollectionSession(context);
    assert.equal(reads.length, 4);
    assert.equal(direct.mock.callCount(), 1);
    for (const request of reads) assert.deepEqual(request, {
      api: "mtop.taobao.gcm.collection.detail", v: "2.0", data: { collectionId: "123" },
      dataType: "originaljsonp", syncCookieMode: true, timeout: 30000,
    });
    assert.deepEqual(context.pages(), [task]);
    assert.equal(await task.locator("input").inputValue(), "草稿");
  } finally { await context.close(); }
});
test("collection submission handles overlays, delayed confirmation, rejections and list reconciliation",
  { timeout: 35_000, concurrency: true }, async t => {
    await Promise.all(["receipt", "rejected", "toast", "pending", "invalid", "disappeared"].map(scenario =>
      t.test(scenario, async () => {
        const page = await browser.newPage();
        const checkpoints: string[] = [];
        let lookups = 0;
        let requests = 0;
        try {
          await page.route("**/*", route => {
            if (route.request().url().includes("collection.create/")) {
              requests++;
              const data = scenario === "rejected" ? { fail: true, errorMsg: "备案材料与剧名不一致" } : { fail: false, model: "123" };
              return route.fulfill({ json: { ret: ["SUCCESS::调用成功"], data } });
            }
            return route.fulfill({ contentType: "text/html; charset=utf-8", body: `
              <button id="create">确认创建</button>
              <div class="PendantWrapper_example scenario-widget" style="position:fixed;inset:0;z-index:100000">
                <img style="width:100%;height:100%;pointer-events:auto">
              </div>
              <div role="dialog" hidden>确认创建合集？<button id="ok">确定</button></div>
              <script>
                window.clicks = 0;
                const send = () => fetch('/h5/mtop.taobao.gcm.collection.create/1.0/', { method: 'POST' });
                const scenario = '${scenario}';
                create.onclick = () => {
                  window.clicks++;
                  if (scenario === "receipt") setTimeout(() => { ok.parentNode.hidden = false }, 450);
                  if (scenario === "rejected") send();
                  if (scenario === "toast") {
                    const msg = document.createElement("div");
                    msg.className = "tbd-message-error";
                    msg.textContent = "作品暂不支持该类型";
                    document.body.append(msg);
                    setTimeout(() => msg.remove(), 60);
                  }
                  if (scenario === "invalid") create.insertAdjacentHTML("afterend", '<div class="field">请填写集数</div>');
                  if (scenario === "disappeared") create.remove();
                };
                ok.onclick = () => { window.finalClick = Date.now(); ok.parentNode.hidden = true; send() };
              </script>` });
          });
          await page.goto("https://creator.guanghe.taobao.com/page/unify/collect-create");
          assert.equal(await page.locator("#create").innerText(), "确认创建");
          assert.equal(await page.evaluate(() => document.elementFromPoint(20, 16)?.tagName), "IMG");
          const before = Date.now();
          const result = submitTaobaoCollection(page, {
            onSubmitCheckpoint: checkpoint => { checkpoints.push(checkpoint.state); },
          }, async id => {
            lookups++;
            if (scenario === "disappeared") throw new Error("同名合集无法确认");
            if (scenario === "pending" && lookups === 1) return;
            if (scenario === "toast") return;
            assert.equal(id, scenario === "receipt" ? "123" : undefined);
            return verifiedPlan;
          }, ".field:visible");
          if (scenario === "rejected" || scenario === "invalid") {
            await assert.rejects(result, scenario === "rejected" ? /CREATE_REJECTED: 备案材料与剧名不一致/ : /FORM_INVALID: 请填写集数/);
            assert.deepEqual(checkpoints, ["submitting", "rejected"]);
            assert.equal(lookups, 0);
          } else if (scenario === "toast" || scenario === "disappeared") {
            await assert.rejects(result, scenario === "toast" ? /淘宝页面提示：作品暂不支持该类型/ : /同名合集无法确认/);
            assert.deepEqual(checkpoints, ["submitting"]);
          } else {
            assert.equal((await result).collectionId, "123");
            assert.deepEqual(checkpoints, ["submitting", "confirmed"]);
            assert.equal(lookups, scenario === "pending" ? 2 : 1);
          }
          assert.ok(Date.now() - before >= 10_000);
          if (scenario === "receipt") assert.ok(await page.evaluate("Date.now() - window.finalClick >= 10000"));
          assert.equal(requests, ["receipt", "rejected"].includes(scenario) ? 1 : 0);
          assert.equal(await page.evaluate("window.clicks"), 1);
          assert.equal(await page.locator(".scenario-widget img").evaluate(el => getComputedStyle(el).pointerEvents), "auto");
          assert.equal(page.listenerCount("response"), 0);
        } finally { await page.close(); }
      })));
  });
