// oxlint-disable typescript/no-floating-promises
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const workspaceRoot = path.resolve(import.meta.dirname, "../../../../");
process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(workspaceRoot, ".cache/playwright-browsers");

const [
  { chromium },
  {
    clickIqiyiButton,
    fillIqiyiField,
    iqiyiButtonDiagnostic,
    selectFirstIqiyiOption,
    throwIfIqiyiFormInvalid,
    uploadIqiyiFiles,
  },
] = await Promise.all([
  import("playwright"),
  import("../../src/automation/form-controls.js"),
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

const fixtureDir = await mkdtemp(path.join(tmpdir(), "iqiyi-proof-upload-"));
const proofFiles = await Promise.all(
  ["知识产权声明-1.jpg", "知识产权声明-2.jpg"].map(
    async (name) => {
      const file = path.join(fixtureDir, name);
      await writeFile(file, name);
      return file;
    },
  ),
);

after(async () => {
  await rm(fixtureDir, { recursive: true, force: true });
});

test("clicks the exact 提交项目 button instead of a save action", async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: cachedChromiumExecutable,
  });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <button type="button" id="save">保存项目</button>
      <button type="button" id="submit-review">提交审核</button>
      <button type="button" id="submit-project">提交项目</button>
      <script>
        window.clickedAction = '';
        document.querySelectorAll('button').forEach((button) => {
          button.addEventListener('click', () => { window.clickedAction = button.id; });
        });
      </script>
    `);

    assert.equal(await clickIqiyiButton(page, ["提交项目"]), "提交项目");
    assert.equal(
      await page.evaluate(() => (window as unknown as { clickedAction: string }).clickedAction),
      "submit-project",
    );
  } finally {
    await browser.close();
  }
});

test("waits for the 提交项目 button to become enabled", async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: cachedChromiumExecutable,
  });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <button type="button" id="submit-project" disabled>提交项目</button>
      <script>
        window.clickedAction = '';
        const button = document.querySelector('#submit-project');
        button.addEventListener('click', () => { window.clickedAction = button.id; });
        setTimeout(() => { button.disabled = false; }, 150);
      </script>
    `);

    assert.equal(
      await clickIqiyiButton(page, ["提交项目"], { timeoutMs: 1_000, pollIntervalMs: 50 }),
      "提交项目",
    );
    assert.equal(
      await page.evaluate(() => (window as unknown as { clickedAction: string }).clickedAction),
      "submit-project",
    );
  } finally {
    await browser.close();
  }
});

test("reports whether the submit target is disabled when it cannot be clicked", async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: cachedChromiumExecutable,
  });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <button type="button">保存项目</button>
      <button type="button" disabled>提交项目</button>
    `);

    assert.equal(
      await clickIqiyiButton(page, ["提交项目"], { timeoutMs: 100, pollIntervalMs: 50 }),
      null,
    );
    assert.match(
      await iqiyiButtonDiagnostic(page, ["提交项目"]),
      /targets=提交项目\[0\]=visible:true,enabled:false; visibleButtons=保存项目 \| 提交项目/u,
    );
  } finally {
    await browser.close();
  }
});

test("uploads every production proof file to the intellectual-property declaration input", { timeout: 15000 }, async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: cachedChromiumExecutable,
  });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <div class="upload-slot">
        <span>知识产权声明文件</span>
        <input id="production-proofs" type="file" multiple>
      </div>
    `);

    await uploadIqiyiFiles(page, {}, {
      aliases: ["知识产权声明文件"],
      files: proofFiles,
      required: true,
    });
    const productionNames = await page.locator("#production-proofs").evaluate(
      (element) => Array.from((element as HTMLInputElement).files ?? [], (file) => file.name),
    );
    assert.deepEqual(productionNames, ["知识产权声明-1.jpg", "知识产权声明-2.jpg"]);
  } finally {
    await browser.close();
  }
});

test("finds an upload input by field semantics when upload-slot class is absent", { timeout: 15000 }, async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: cachedChromiumExecutable,
  });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <section class="modern-proof-field">
        <div><span>知识产权声明文件</span></div>
        <div class="modern-proof-control"><input id="modern-production-proofs" type="file" multiple></div>
      </section>
    `);

    await uploadIqiyiFiles(page, {}, {
      aliases: ["知识产权声明文件"],
      files: proofFiles,
      required: true,
    });
    const productionNames = await page.locator("#modern-production-proofs").evaluate(
      (element) => Array.from((element as HTMLInputElement).files ?? [], (file) => file.name),
    );
    assert.deepEqual(productionNames, ["知识产权声明-1.jpg", "知识产权声明-2.jpg"]);
  } finally {
    await browser.close();
  }
});

test("uses a file chooser when the upload input is created only after clicking", { timeout: 20000 }, async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: cachedChromiumExecutable,
  });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <section class="modern-proof-field">
        <span>知识产权声明文件</span>
        <button id="choose-production-proofs" type="button">上传文件</button>
      </section>
      <script>
        document.querySelector('#choose-production-proofs').addEventListener('click', () => {
          let input = document.querySelector('#dynamic-production-proofs');
          if (!input) {
            input = document.createElement('input');
            input.id = 'dynamic-production-proofs';
            input.type = 'file';
            input.multiple = true;
            input.hidden = true;
            document.querySelector('.modern-proof-field').appendChild(input);
          }
          input.click();
        });
      </script>
    `);

    await uploadIqiyiFiles(page, {}, {
      aliases: ["知识产权声明文件"],
      files: proofFiles,
      required: true,
    });
    const productionNames = await page.locator("#dynamic-production-proofs").evaluate(
      (element) => Array.from((element as HTMLInputElement).files ?? [], (file) => file.name),
    );
    assert.deepEqual(productionNames, ["知识产权声明-1.jpg", "知识产权声明-2.jpg"]);
  } finally {
    await browser.close();
  }
});

test("waits for a lazily rendered upload field", { timeout: 20000 }, async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: cachedChromiumExecutable,
  });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <main id="qualification-section"></main>
      <script>
        window.setTimeout(() => {
          document.querySelector('#qualification-section').innerHTML =
            '<div class="async-proof-field"><span>知识产权声明文件</span>'
            + '<input id="async-production-proofs" type="file" multiple></div>';
        }, 700);
      </script>
    `);

    await uploadIqiyiFiles(page, {}, {
      aliases: ["知识产权声明文件"],
      files: proofFiles,
      required: true,
    });
    const productionNames = await page.locator("#async-production-proofs").evaluate(
      (element) => Array.from((element as HTMLInputElement).files ?? [], (file) => file.name),
    );
    assert.deepEqual(productionNames, ["知识产权声明-1.jpg", "知识产权声明-2.jpg"]);
  } finally {
    await browser.close();
  }
});

test("selects the fixed no-company values through custom mp-radio controls", {
  timeout: 15000,
}, async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: cachedChromiumExecutable,
  });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <style>
        body { min-height: 2200px; }
        .mp-form-item { margin-top: 1500px; }
        .mp-radio { pointer-events: none; }
        .mp-radio__original { position: absolute; left: -10000px; }
      </style>
      <div class="mp-form-item">
        <label for="hasProductionList" class="mp-form-item__label" style="width: 220px;">制作方</label>
        <div class="mp-form-item__content" style="margin-left: 220px;">
          <div role="radiogroup" class="mp-radio-group">
            <label role="radio" aria-checked="true" class="mp-radio is-checked">
              <span class="mp-radio__input is-checked">
                <span class="mp-radio__inner"></span>
                <input name="hasProductionList" type="radio" class="mp-radio__original" value="1" checked>
              </span>
              <span class="mp-radio__label">有制作方</span>
            </label>
            <label role="radio" aria-checked="false" class="mp-radio">
              <span class="mp-radio__input">
                <span class="mp-radio__inner"></span>
                <input name="hasProductionList" type="radio" class="mp-radio__original" value="0">
              </span>
              <span class="mp-radio__label">无制作方</span>
            </label>
          </div>
        </div>
      </div>
      <div class="mp-form-item">
        <label for="hasCoPresenterList" class="mp-form-item__label" style="width: 220px;">联合出品方</label>
        <div class="mp-form-item__content" style="margin-left: 220px;">
          <div role="radiogroup" class="mp-radio-group">
            <label role="radio" aria-checked="true" class="mp-radio is-checked">
              <span class="mp-radio__input is-checked">
                <span class="mp-radio__inner"></span>
                <input name="hasCoPresenterList" type="radio" class="mp-radio__original" value="1" checked>
              </span>
              <span class="mp-radio__label">有联合出品方</span>
            </label>
            <label role="radio" aria-checked="false" class="mp-radio">
              <span class="mp-radio__input">
                <span class="mp-radio__inner"></span>
                <input name="hasCoPresenterList" type="radio" class="mp-radio__original" value="0">
              </span>
              <span class="mp-radio__label">无联合出品方</span>
            </label>
          </div>
        </div>
      </div>
      <script>
        document.querySelectorAll('.mp-radio__original').forEach((input) => {
          input.addEventListener('change', () => {
            document.querySelectorAll('.mp-radio').forEach((label) => {
              const currentInput = label.querySelector('.mp-radio__original');
              label.setAttribute('aria-checked', String(currentInput.checked));
              label.classList.toggle('is-checked', currentInput.checked);
              label.querySelector('.mp-radio__input').classList.toggle('is-checked', currentInput.checked);
            });
          });
        });
      </script>
    `);

    await fillIqiyiField(page, {}, {
      aliases: ["制作方"],
      value: "无制作方",
      kind: "choice",
      required: true,
    });
    await fillIqiyiField(page, {}, {
      aliases: ["联合出品方"],
      value: "无联合出品方",
      kind: "choice",
      required: true,
    });

    assert.equal(await page.locator('input[name="hasProductionList"][value="0"]').isChecked(), true);
    assert.equal(
      await page.locator('input[name="hasCoPresenterList"][value="0"]').isChecked(),
      true,
    );
    assert.equal(
      await page.locator("label[role='radio']")
        .filter({ hasText: /^\s*无制作方\s*$/u })
        .getAttribute("aria-checked"),
      "true",
    );
    assert.equal(
      await page.locator("label[role='radio']")
        .filter({ hasText: /^\s*无联合出品方\s*$/u })
        .getAttribute("aria-checked"),
      "true",
    );
  } finally {
    await browser.close();
  }
});

test("fills the short-drama 分类 radio and multiple 标签 checkboxes", { timeout: 15000 }, async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: cachedChromiumExecutable,
  });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <div class="mp-form-item">
        <label class="mp-form-item__label">分类</label>
        <div class="mp-form-item__content">
          <label role="radio" aria-checked="false"><input name="category" type="radio"><span>男频</span></label>
          <label role="radio" aria-checked="false"><input name="category" type="radio"><span>女频</span></label>
        </div>
      </div>
      <div class="mp-form-item">
        <label class="mp-form-item__label">标签</label>
        <div class="mp-form-item__content">
          <label role="checkbox" aria-checked="false"><input id="urban" type="checkbox"><span>都市</span></label>
          <label role="checkbox" aria-checked="false"><input id="revenge" type="checkbox"><span>复仇</span></label>
        </div>
      </div>
    `);

    await fillIqiyiField(page, {}, {
      aliases: ["分类"],
      value: "男频",
      kind: "choice",
      required: true,
    });
    for (const tag of ["都市", "复仇"]) {
      await fillIqiyiField(page, {}, {
        aliases: ["标签"],
        value: tag,
        kind: "choice",
        required: true,
      });
    }

    assert.equal(await page.locator("input[name='category']").first().isChecked(), true);
    assert.equal(await page.locator("#urban").isChecked(), true);
    assert.equal(await page.locator("#revenge").isChecked(), true);
  } finally {
    await browser.close();
  }
});

test("confirms the 设置封面图 mp-popup after cover upload", { timeout: 20000 }, async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: cachedChromiumExecutable,
  });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <div class="upload-slot">
        <span>封面编辑</span>
        <input id="cover-files" type="file" multiple>
      </div>
      <div id="cover-popup" class="mp-popup base-popup-block" style="display: none; width: 800px;">
        <div class="mp-popup-title">设置封面图</div>
        <div class="mp-popup-content">
          <div class="ratio-title">裁剪16:9</div>
          <div class="thumbnail-preview"><img alt="16:9 preview"></div>
          <div class="cropper-container"></div>
        </div>
        <div class="mp-popup-btn">
          <button type="button">取消</button>
          <button id="cover-confirm" type="button">确定</button>
        </div>
      </div>
      <script>
        document.querySelector('#cover-files').addEventListener('change', () => {
          document.querySelector('#cover-popup').style.display = 'block';
        });
        document.querySelector('#cover-confirm').addEventListener('click', (event) => {
          event.currentTarget.dataset.clicked = 'true';
          document.querySelector('#cover-popup').style.display = 'none';
        });
      </script>
    `);

    await uploadIqiyiFiles(page, {}, {
      aliases: ["封面编辑", "封面"],
      files: proofFiles.slice(0, 2),
      required: true,
      settleCoverEditor: true,
    });

    assert.equal(await page.locator("#cover-confirm").getAttribute("data-clicked"), "true");
    assert.equal(await page.locator("#cover-popup").isVisible(), false);
  } finally {
    await browser.close();
  }
});

test("keeps each invalid field name and excludes hidden errors, values and duplicate messages", async () => {
  const browser = await chromium.launch({ headless: true, executablePath: cachedChromiumExecutable });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="mp-form-item"><label class="mp-form-item__label"><span>*</span>是否纳逗Pro专区IP</label>
        <div class="mp-form-item__content"><label>否</label><div class="mp-form-item__error">不可为空</div></div>
      </div>
      <div class="mp-form-item"><label for="phone">联系电话：</label><input value="private">
        <div class="mp-form-item__error">不可为空</div><div class="mp-form-item__error">不可为空</div>
      </div>
      <div style="display:none"><div class="mp-form-item__error">忽略</div></div>
      <div role="alert" class="mp-toast--success">上传成功</div>
    `);
    await assert.rejects(throwIfIqiyiFormInvalid(page), {
      message: "IQIYI_DRAMA_FORM_INVALID: 是否纳逗Pro专区IP：不可为空；联系电话：不可为空",
    });
  } finally {
    await browser.close();
  }
});

test("the selected signing option must stick, with a bounded wait when options never load", async () => {
  const browser = await chromium.launch({ headless: true, executablePath: cachedChromiumExecutable });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div><label>签约意向</label><input readonly aria-controls="current"></div>
      <div role="option">无关选项</div><div id="current"></div>`);
    const config = { aliases: ["签约意向"], required: true, timeoutMs: 250 };
    await assert.rejects(selectFirstIqiyiOption(page, {}, config), /FIRST_OPTION_NOT_FOUND: 签约意向/u);
    await page.locator("#current").evaluate((el) => el.innerHTML = '<span role="option">内容合作协议</span>');
    await assert.rejects(selectFirstIqiyiOption(page, {}, config), /签约意向未选中/u);
    await page.setContent(`<div class="mp-form-item"><label for="intentionType">签约意向</label>
      <div class="mp-form-item__content"><span>平台指定的签约意向</span></div></div>`);
    assert.equal(await selectFirstIqiyiOption(page, {}, config), "平台指定的签约意向");
  } finally {
    await browser.close();
  }
});

test("waits for delayed 签约意向 options and skips disabled and unrelated choices", { timeout: 15000 }, async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: cachedChromiumExecutable,
  });
  const page = await browser.newPage();

  try {
    await page.setContent(`
      <div class="mp-form-item">
        <label class="mp-form-item__label" for="intentionType">签约意向</label>
        <div class="mp-form-item__content">
          <div class="mp-select intention-select">
            <input id="intentionType" readonly placeholder="请选择签约意向">
          </div>
        </div>
      </div>
      <span role="option">其他下拉框</span>
      <ul id="intention-options" style="display:none">
        <li class="mp-select-pulldown__item is-disabled" role="option">不可选</li>
        <li class="mp-select-pulldown__item" aria-disabled="true">不可选</li>
        <li class="mp-select-pulldown__item">内容合作协议</li>
        <li class="mp-select-pulldown__item">其他合作协议</li>
      </ul>
      <script>
        const input = document.querySelector('#intentionType');
        const options = document.querySelector('#intention-options');
        input.addEventListener('click', () => { setTimeout(() => { options.style.display = 'block'; }, 600); });
        options.querySelectorAll('.mp-select-pulldown__item').forEach((option) => {
          option.addEventListener('click', () => {
            input.value = option.textContent;
            input.dataset.selected = option.textContent;
            options.style.display = 'none';
          });
        });
      </script>
    `);

    const selected = await selectFirstIqiyiOption(page, {}, {
      aliases: ["签约意向"],
      placeholders: ["请选择签约意向"],
      required: true,
    });

    assert.equal(selected, "内容合作协议");
    assert.equal(await page.locator("#intentionType").getAttribute("data-selected"), "内容合作协议");
    assert.equal(await page.locator("#intentionType").inputValue(), "内容合作协议");
  } finally {
    await browser.close();
  }
});
