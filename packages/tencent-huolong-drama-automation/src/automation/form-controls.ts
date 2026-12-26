import { observeEpisodeSubmit, type EpisodeSubmitTrace } from "./episode-submit-trace.js";
import { resolveFile } from "../shared/resolve-file.js";
export { resolveFile } from "../shared/resolve-file.js";
import type { Frame, Locator, Page, Request, Response } from "playwright";
import { TENCENT_HUOLONG_DRAMA_ADD_URL, tencentHuolongThemeOptionId } from "../shared/constants.js";
import {
  tencentHuolongAiCreationDeclarationFile,
  tencentHuolongNonInfringementCommitmentFile,
} from "../shared/fixed-assets.js";
import { log } from "../shared/logger.js";
import type {
  ClaimedTencentHuolongDramaTask,
  TencentHuolongKeyword,
  TencentHuolongRuntimeOptions,
  TencentHuolongTheme,
} from "../shared/types.js";
import type { TencentHuolongCoverFiles } from "../shared/covers.js";
import { repairTencentHuolongSubtitle, type TencentHuolongCreativeMetadata } from "../shared/subtitle.js";
import { repairTencentHuolongSummary, summaryIssue } from "../shared/publication-metadata.js";

export async function fillTencentHuolongPeriod(page: Page, metadata: Pick<TencentHuolongCreativeMetadata, "era" | "isCostume">) {
  const field = page.locator('[data-field-name="plot_year_drama"]');
  if (!await field.isVisible()) return;
  if (!metadata.era || !metadata.isCostume) throw new Error("TENCENT_HUOLONG_DRAMA_PERIOD_AND_COSTUME_REQUIRED");
  const values = { 古代: "92630", 近代: "92631", 现代: "92632", 当代: "92633" };
  const select = field.locator('div[data-value]').first();
  if (await select.getAttribute("data-value") !== values[metadata.era]) {
    await field.locator('div[class*="_input_"]').first().click();
    await page.locator(`[data-value="${values[metadata.era]}"]`).filter({ visible: true }).last().click();
    await page.waitForFunction(({ value }) => document.querySelector('[data-field-name="plot_year_drama"] div[data-value]')?.getAttribute("data-value") === value, { value: values[metadata.era] });
  }
  await checkRadioByFieldName(page, "micro_series_guzhuang", metadata.isCostume === "是" ? 0 : 1);
}

async function clickFieldOption(page: Page, fieldName: string, text: string) {
  const option = page.locator(`[data-field-name="${fieldName}"]`).getByText(text, { exact: true }).filter({ visible: true });
  await option.first().click({ timeout: 15_000 });
}

async function waitForChecked(page: Page, input: Locator, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  do {
    if (await input.isChecked().catch(() => false)) return true;
    await page.waitForTimeout(50);
  } while (Date.now() < deadline);
  return input.isChecked().catch(() => false);
}

async function checkCustomControl(page: Page, input: Locator, description: string) {
  await input.waitFor({ state: "attached", timeout: 15_000 });
  if (await input.isChecked().catch(() => false)) return;

  const targets = [
    input.locator("xpath=ancestor::label[1]"),
    input.locator("xpath=.."),
    input.locator('xpath=ancestor::*[@role="radio" or @role="checkbox"][1]'),
  ];
  for (const target of targets) {
    if (await target.count() === 0 || !await target.isVisible().catch(() => false)) continue;
    // The wizard's fixed action bar can cover a control that Playwright still
    // considers in view. Center it before clicking the custom label.
    await target.evaluate(element => element.scrollIntoView({ block: "center" }));
    await target.click({ timeout: 5_000 }).catch(() => undefined);
    if (await waitForChecked(page, input)) return;
  }

  await input.evaluate((element) => (element as HTMLElement).click()).catch(() => undefined);
  if (await waitForChecked(page, input)) return;
  throw new Error(`TENCENT_HUOLONG_DRAMA_CONTROL_NOT_SELECTED: ${description}`);
}

async function checkNamedRadio(page: Page, name: string, index: number) {
  const radio = page.locator(`input[type="radio"][name="${name}"]`).nth(index);
  await checkCustomControl(page, radio, `${name}[${index}]`);
}

async function checkRadioByFieldName(page: Page, fieldName: string, index: number) {
  const radio = page.locator(`[data-field-name="${fieldName}"] input[type="radio"]`).nth(index);
  await checkCustomControl(page, radio, `${fieldName}[${index}]`);
}

async function fillField(page: Page, fieldName: string, value: string) {
  const input = page.locator(`[data-field-name="${fieldName}"] input, [data-field-name="${fieldName}"] textarea`).first();
  await input.waitFor({ state: "visible", timeout: 20_000 });
  await input.fill(value);
  return input;
}

async function readThemeSelection(select: Locator, trigger: Locator) {
  const [value, label] = await Promise.all([
    select.getAttribute("data-value").catch(() => null),
    trigger.textContent().then((text) => text?.trim() ?? "").catch(() => ""),
  ]);
  return { label, value };
}

async function themeSelected(
  select: Locator,
  trigger: Locator,
  optionId: string,
  theme: TencentHuolongTheme,
) {
  const selection = await readThemeSelection(select, trigger);
  return selection.value === optionId || selection.label === theme;
}

async function waitForThemeSelected(
  page: Page,
  select: Locator,
  trigger: Locator,
  optionId: string,
  theme: TencentHuolongTheme,
  timeout = 3_000,
) {
  const deadline = Date.now() + timeout;
  do {
    if (await themeSelected(select, trigger, optionId, theme)) return true;
    await page.waitForTimeout(50);
  } while (Date.now() < deadline);
  return themeSelected(select, trigger, optionId, theme);
}

async function themeDropdownOpen(optionList: Locator) {
  return optionList.evaluate((element) => {
    const node = element as HTMLElement;
    const style = window.getComputedStyle(node);
    return node.getBoundingClientRect().height > 0
      && style.display !== "none"
      && style.visibility !== "hidden";
  }).catch(() => false);
}

async function waitForThemeDropdownClosed(page: Page, optionList: Locator, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  do {
    if (!await themeDropdownOpen(optionList)) return true;
    await page.waitForTimeout(50);
  } while (Date.now() < deadline);
  return !await themeDropdownOpen(optionList);
}

async function waitForThemeDropdownOpen(page: Page, optionList: Locator, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  do {
    if (await themeDropdownOpen(optionList)) return true;
    await page.waitForTimeout(50);
  } while (Date.now() < deadline);
  return themeDropdownOpen(optionList);
}

export async function chooseTheme(
  page: Page,
  theme: TencentHuolongTheme,
  options: TencentHuolongRuntimeOptions,
) {
  const root = page.locator('[data-field-name="micro_comic_theme"]');
  const select = root.locator('div[class*="_select_"]').first();
  const trigger = root.locator('div[class*="_input_"]').first();
  const optionList = root.locator('div[class*="_optionList_"]').first();
  const optionId = tencentHuolongThemeOptionId[theme];
  await trigger.waitFor({ state: "visible", timeout: 15_000 });
  if (await themeSelected(select, trigger, optionId, theme)) {
    log(options, `[tencent-huolong-drama] 题材类型已是：${theme}`);
    return;
  }

  await trigger.evaluate(element => element.scrollIntoView({ block: "center" }));
  if (!await themeDropdownOpen(optionList)) {
    await trigger.click({ timeout: 10_000 });
    if (!await waitForThemeDropdownOpen(page, optionList)) {
      // The fixed footer can intercept forced pointer clicks. Invoke this field's own
      // trigger only while it is closed, then verify that its list actually opened.
      await trigger.evaluate(element => (element as HTMLElement).click());
      if (!await waitForThemeDropdownOpen(page, optionList)) {
        throw new Error(`TENCENT_HUOLONG_DRAMA_THEME_DROPDOWN_NOT_OPENED: 题材类型「${theme}」下拉列表未展开`);
      }
    }
  }

  const index = Object.keys(tencentHuolongThemeOptionId).indexOf(theme);
  await optionList.evaluate((element, scrollTop) => {
    element.scrollTop = scrollTop;
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
  }, Math.max(0, index - 2) * 40);
  await page.waitForTimeout(150);

  const option = root.locator(`[data-value="${optionId}"]`).first();
  await option.waitFor({ state: "visible", timeout: 10_000 });
  const viewportScroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
  await option.click({ timeout: 10_000 });
  await page.evaluate(({ x, y }) => window.scrollTo(x, y), viewportScroll);

  if (!await waitForThemeSelected(page, select, trigger, optionId, theme)) {
    if (!await themeDropdownOpen(optionList)) {
      await trigger.click({ timeout: 10_000 });
      await waitForThemeDropdownOpen(page, optionList);
    }
    await option.waitFor({ state: "visible", timeout: 10_000 });
    await option.dispatchEvent("pointerdown", { button: 0 });
    await option.dispatchEvent("mousedown", { button: 0 });
    await option.dispatchEvent("pointerup", { button: 0 });
    await option.dispatchEvent("mouseup", { button: 0 });
    await option.dispatchEvent("click", { button: 0 });
  }
  if (!await waitForThemeSelected(page, select, trigger, optionId, theme)) {
    const selection = await readThemeSelection(select, trigger);
    throw new Error(
      `TENCENT_HUOLONG_DRAMA_THEME_NOT_SELECTED: ${theme}; actualValue=${selection.value ?? ""}; actualLabel=${selection.label}`,
    );
  }

  // Selecting an option starts a collapse animation. Do not click the trigger
  // immediately here, otherwise it can reopen the dropdown while it is closing.
  let closed = await waitForThemeDropdownClosed(page, optionList);
  if (!closed) {
    await page.keyboard.press("Escape");
    closed = await waitForThemeDropdownClosed(page, optionList, 1_000);
  }
  if (!closed) {
    // A real click outside is required by this React select. Synthetic DOM
    // events leave the select in its `_focused_` state on some page versions.
    const triggerBox = await trigger.boundingBox();
    if (triggerBox) {
      await page.mouse.click(
        Math.max(2, triggerBox.x - 12),
        Math.max(2, triggerBox.y + 2),
      );
    }
    closed = await waitForThemeDropdownClosed(page, optionList, 1_000);
  }
  if (!closed) {
    await trigger.click({ force: true, timeout: 10_000 });
    closed = await waitForThemeDropdownClosed(page, optionList, 2_000);
  }
  if (!closed) {
    // The selected data-value is authoritative. Some page versions keep the
    // animated option container measurable after it has stopped accepting input.
    log(options, `[tencent-huolong-drama] 题材类型已选中，但下拉容器仍有残留：${theme}`);
    return;
  }
  log(options, `[tencent-huolong-drama] 题材类型已选择并收起：${theme}`);
}

async function keywordSelected(option: Locator) {
  return option.evaluate((element) => {
    const className = typeof element.className === "string" ? element.className : "";
    return element.getAttribute("aria-pressed") === "true"
      || element.getAttribute("aria-checked") === "true"
      || element.getAttribute("data-selected") === "true"
      || /(?:^|[_\s-])(?:selected|active|checked|chosen)(?:[_\s-]|$)/iu.test(className);
  }).catch(() => false);
}

export async function selectTencentHuolongKeywords(
  page: Page,
  keywords: readonly [TencentHuolongKeyword, TencentHuolongKeyword],
  options: TencentHuolongRuntimeOptions,
) {
  const root = page.locator('[data-field-name="micro_series_keyword"]').first();
  await root.waitFor({ state: "visible", timeout: 15_000 });
  for (const keyword of new Set(keywords)) {
    const option = root.getByRole("button", { name: keyword, exact: true }).first();
    await option.waitFor({ state: "visible", timeout: 10_000 });
    if (!await keywordSelected(option)) {
      await option.click({ timeout: 10_000 });
      await page.waitForTimeout(100);
    }
  }

  const error = root.getByText(/关键词至少选择\s*2\s*个/u).filter({ visible: true });
  if (await error.count() > 0) {
    throw new Error(
      `TENCENT_HUOLONG_DRAMA_KEYWORDS_NOT_SELECTED: expected=${keywords.join("、")}`,
    );
  }
  const selectedCount = await root.locator('[role="button"]').evaluateAll((elements) =>
    elements.filter((element) => {
      const className = typeof element.className === "string" ? element.className : "";
      return element.getAttribute("aria-pressed") === "true"
        || element.getAttribute("aria-checked") === "true"
        || element.getAttribute("data-selected") === "true"
        || /(?:^|[_\s-])(?:selected|active|checked|chosen)(?:[_\s-]|$)/iu.test(className);
    }).length,
  );
  if (selectedCount > 0 && selectedCount < 2) {
    throw new Error(
      `TENCENT_HUOLONG_DRAMA_KEYWORDS_NOT_SELECTED: selected=${selectedCount}; expected=${keywords.join("、")}`,
    );
  }
  log(options, `[tencent-huolong-drama] 关键词已选择：${keywords.join("、")}`);
}

async function confirmCropIfPresent(page: Page, timeout = 15_000) {
  const platformConfirm = page.locator('button[dt-mpid="上传封面确定"]');
  const textConfirm = page.getByRole("button", {
    name: /^(?:使用|确定|确认|完成|保存)$/u,
  });
  const confirm = platformConfirm.or(textConfirm).filter({ visible: true }).last();
  const appeared = await confirm.waitFor({ state: "visible", timeout })
    .then(() => true, () => false);
  if (!appeared) return false;

  const dialog = confirm.locator('xpath=ancestor::*[@role="dialog"][1]');
  await confirm.click({ timeout: 15_000 });
  await confirm.waitFor({ state: "hidden", timeout: 30_000 });
  if (await dialog.count() > 0) {
    await dialog.waitFor({ state: "hidden", timeout: 30_000 }).catch(() => undefined);
  }
  return true;
}

type UploadCoverOptions = {
  automaticExpansionSelector?: string;
  description: string;
  file: string;
  inputIndex: number;
  inputSelectors?: string[];
  uploadDialogTitle?: RegExp;
  uploadDialogInputSelectors?: string[];
  triggerSelectors?: string[];
  labels: string[];
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function openCoverFileChooser(
  page: Page,
  trigger: Locator,
  description: string,
) {
  const attempt = async () => {
    const results = await Promise.allSettled([
      page.waitForEvent("filechooser", { timeout: 15_000 }),
      trigger.click({ timeout: 15_000 }),
    ]);
    if (results[0].status === "fulfilled") return results[0].value;
    const clickError = results[1].status === "rejected" ? `; click=${errorMessage(results[1].reason)}` : "";
    throw new Error(`${errorMessage(results[0].reason)}${clickError}`);
  };

  try {
    return await attempt();
  } catch (firstError) {
    const recoveredDialog = await confirmCropIfPresent(page, 1_000);
    if (!recoveredDialog) {
      throw new Error(
        `TENCENT_HUOLONG_DRAMA_FILE_CHOOSER_NOT_OPENED: ${description}; ${errorMessage(firstError)}`,
        { cause: firstError },
      );
    }
  }
  try {
    return await attempt();
  } catch (retryError) {
    throw new Error(
      `TENCENT_HUOLONG_DRAMA_FILE_CHOOSER_NOT_OPENED_AFTER_CROP_RECOVERY: ${description}; ${errorMessage(retryError)}`,
      { cause: retryError },
    );
  }
}

async function uploadCoverThroughDialog(
  page: Page,
  trigger: Locator,
  options: UploadCoverOptions,
) {
  const dialogTitle = options.uploadDialogTitle;
  if (!dialogTitle) return false;

  const dialog = page.locator('[role="dialog"][aria-modal="true"], .ReactModal__Content')
    .filter({ hasText: dialogTitle, visible: true })
    .last();
  if (!await dialog.isVisible().catch(() => false)) {
    await trigger.click({ timeout: 15_000 });
    await dialog.waitFor({ state: "visible", timeout: 15_000 });
  }

  let interrupted = false;
  for (const label of ["中断扩图", "停止扩图", "取消扩图"]) {
    const interrupt = dialog.getByRole("button", { name: label, exact: true }).filter({ visible: true });
    if (await interrupt.count() > 0 && await interrupt.first().isEnabled()) {
      await interrupt.first().click({ timeout: 15_000 });
      interrupted = true;
      break;
    }
  }
  if (interrupted && !await dialog.isVisible().catch(() => false)) {
    await trigger.click({ timeout: 15_000 });
    await dialog.waitFor({ state: "visible", timeout: 15_000 });
  }

  const uploadTab = dialog.getByRole("button", { name: "上传封面", exact: true }).filter({ visible: true });
  await uploadTab.waitFor({ state: "visible", timeout: 15_000 });
  await uploadTab.click({ timeout: 15_000 });
  await dialog.locator('div[class*="_uploadPanel_"]')
    .filter({ visible: true })
    .first()
    .waitFor({ state: "visible", timeout: 15_000 });

  const preciseInput = (options.uploadDialogInputSelectors ?? [])
    .map((selector) => dialog.locator(selector))
    .reduce((combined, input) => combined ? combined.or(input) : input, null as Locator | null);
  const input = (preciseInput ?? dialog.locator('input[type="file"]:not([id$="_ai"])')).first();
  await input.waitFor({ state: "attached", timeout: 15_000 });
  await input.setInputFiles(options.file, { timeout: 60_000 });
  await confirmCropIfPresent(page);
  await dialog.waitFor({ state: "hidden", timeout: 30_000 });
  return true;
}

async function uploadCover(
  page: Page,
  options: UploadCoverOptions,
  runtimeOptions: TencentHuolongRuntimeOptions,
) {
  await confirmCropIfPresent(page, 250);
  log(runtimeOptions, `[tencent-huolong-drama] 开始上传${options.description}`);

  if (options.automaticExpansionSelector) {
    const expansionRoot = page.locator(options.automaticExpansionSelector)
      .filter({ visible: true })
      .first();
    const expanding = expansionRoot
      .getByText("AI扩图中...", { exact: false })
      .filter({ visible: true });
    if (await expanding.count() > 0) {
      log(
        runtimeOptions,
        `[tencent-huolong-drama] 检测到平台正在自动扩图，立即切换到上传封面并用本地${options.description}覆盖`,
      );
      const expansionTrigger = expansionRoot.locator('div[class*="_aiExpandingTrigger_"]').first();
      if (await uploadCoverThroughDialog(page, expansionTrigger, options)) {
        log(runtimeOptions, `[tencent-huolong-drama] ${options.description}已覆盖平台AI扩图`);
        return;
      }
    }
  }

  for (const selector of options.inputSelectors ?? []) {
    const input = page.locator(selector).first();
    if (await input.count() > 0) {
      await input.setInputFiles(options.file);
      await confirmCropIfPresent(page);
      log(runtimeOptions, `[tencent-huolong-drama] ${options.description}上传并确认完成`);
      return;
    }
  }

  for (const selector of options.triggerSelectors ?? []) {
    const trigger = page.locator(selector).filter({ visible: true }).first();
    const appeared = await trigger.waitFor({ state: "visible", timeout: 15_000 })
      .then(() => true, () => false);
    if (!appeared) continue;
    if (await uploadCoverThroughDialog(page, trigger, options)) {
      log(runtimeOptions, `[tencent-huolong-drama] ${options.description}上传并确认完成`);
      return;
    }
    const chooser = await openCoverFileChooser(page, trigger, options.description);
    await chooser.setFiles(options.file);
    await confirmCropIfPresent(page);
    log(runtimeOptions, `[tencent-huolong-drama] ${options.description}上传并确认完成`);
    return;
  }

  for (const label of options.labels) {
    const trigger = page.getByText(label, { exact: false }).filter({ visible: true }).first();
    if (await trigger.count() === 0) continue;

    if (await uploadCoverThroughDialog(page, trigger, options)) {
      log(runtimeOptions, `[tencent-huolong-drama] ${options.description}上传并确认完成`);
      return;
    }

    const relatedInputs = trigger.locator(
      'xpath=ancestor-or-self::*[.//input[@type="file"]][1]//input[@type="file"]',
    );
    if (await relatedInputs.count() === 1) {
      await relatedInputs.setInputFiles(options.file);
      await confirmCropIfPresent(page);
      log(runtimeOptions, `[tencent-huolong-drama] ${options.description}上传并确认完成`);
      return;
    }

    const chooser = await openCoverFileChooser(page, trigger, options.description);
    await chooser.setFiles(options.file);
    await confirmCropIfPresent(page);
    log(runtimeOptions, `[tencent-huolong-drama] ${options.description}上传并确认完成`);
    return;
  }

  const imageInputs = page.locator([
    'input[type="file"][accept*="image"]',
    'input[type="file"][accept*=".jpg"]',
    'input[type="file"][accept*=".jpeg"]',
    'input[type="file"][accept*=".png"]',
  ].join(","));
  if (options.inputIndex === 1 && await imageInputs.count() > options.inputIndex) {
    await imageInputs.nth(options.inputIndex).setInputFiles(options.file);
    await confirmCropIfPresent(page);
    log(runtimeOptions, `[tencent-huolong-drama] ${options.description}上传并确认完成`);
    return;
  }

  throw new Error(`TENCENT_HUOLONG_DRAMA_UPLOAD_CONTROL_NOT_FOUND: ${options.description}`);
}

async function uploadFilesByFieldName(
  page: Page,
  fieldName: string,
  description: string,
  references: string[],
  options: TencentHuolongRuntimeOptions,
) {
  const localFiles = await Promise.all(references.map((reference) => resolveFile(reference, options)));
  const field = page.locator(`[data-field-name="${fieldName}"]`).first();
  const input = field.locator('input[type="file"]').first();
  await input.waitFor({ state: "attached", timeout: 15_000 });
  const batches = await input.getAttribute("multiple") === null
    ? localFiles.map(file => [file])
    : [localFiles];
  for (const files of batches) {
    await input.setInputFiles(files);
    await waitForDocumentUpload(page, field, description, options);
  }
}

async function waitForDocumentUpload(
  page: Page,
  field: Locator,
  description: string,
  options: TencentHuolongRuntimeOptions,
) {

  const pendingSpinners = field.locator('span[class*="_spin_"]').filter({ visible: true });
  const deadline = Date.now() + 5 * 60_000;
  let lastPendingCount = -1;
  let quietSince: number | null = null;
  while (Date.now() < deadline) {
    const pendingCount = await pendingSpinners.count();
    if (pendingCount !== lastPendingCount) {
      log(
        options,
        `[tencent-huolong-drama] ${description}上传状态：上传中=${pendingCount}`,
      );
      lastPendingCount = pendingCount;
    }
    if (pendingCount === 0) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= 750) {
        log(options, `[tencent-huolong-drama] ${description}已全部上传完成`);
        return;
      }
    } else {
      quietSince = null;
    }
    await page.waitForTimeout(250);
  }

  const [pendingCount, fieldText] = await Promise.all([
    pendingSpinners.count(),
    field.innerText().catch(() => ""),
  ]);
  throw new Error(
    `TENCENT_HUOLONG_DRAMA_DOCUMENT_UPLOAD_TIMEOUT: ${description}; `
      + `pending=${pendingCount}`
      + `${fieldText ? `; detail=${fieldText.replace(/\s+/g, " ").trim()}` : ""}`,
  );
}

export async function fillTencentHuolongAiCreationDeclaration(
  page: Page,
  options: TencentHuolongRuntimeOptions,
  files: string[] = [tencentHuolongAiCreationDeclarationFile],
) {
  const confirmation = page.locator(
    '[data-field-name="cp_statement"] input[type="checkbox"],[data-field-name="cp_statement"] input[type="radio"]',
  ).first();
  await checkCustomControl(page, confirmation, "cp_statement=全AI创作内容");

  const declarationField = page.locator(
    '[data-field-name="ai_creation_declaration"]',
  ).first();
  await declarationField.waitFor({ state: "visible", timeout: 15_000 });
  await uploadFilesByFieldName(
    page,
    "ai_creation_declaration",
    "AI创作声明",
    files,
    options,
  );
  log(options, "[tencent-huolong-drama] 已勾选全AI创作声明并上传声明文件");
}

export async function fillTencentHuolongNonInfringementCommitment(
  page: Page,
  options: TencentHuolongRuntimeOptions,
  files: string[] = [tencentHuolongNonInfringementCommitmentFile],
) {
  await uploadFilesByFieldName(
    page,
    "personal_commitment_letter_file",
    "不侵权承诺函",
    files,
    options,
  );
  log(options, "[tencent-huolong-drama] 已上传不侵权承诺函");
}

export async function fillTencentHuolongAlbumDetails(
  page: Page,
  task: ClaimedTencentHuolongDramaTask,
  metadata: TencentHuolongCreativeMetadata & { summary: string },
  covers: TencentHuolongCoverFiles,
  options: TencentHuolongRuntimeOptions,
) {
  const issue = summaryIssue(metadata.summary);
  if (issue) throw new Error(`腾讯火龙简介检查失败：${issue}`);
  await fillField(page, "user_title", task.playlet.title);
  await fillField(page, "second_title", metadata.subtitle);
  const description = await fillField(page, "user_description", metadata.summary);
  await description.blur();
  if (await description.inputValue() !== metadata.summary) throw new Error("腾讯火龙简介未完整写入，已停止提交");

  await uploadCover(page, {
    description: "横版封面",
    file: covers.landscape,
    inputIndex: 0,
    inputSelectors: ["input#uploadHorCoverButton"],
    labels: ["上传横版图片", "上传横版封面"],
  }, options);
  await uploadCover(page, {
    description: "竖版封面",
    file: covers.portrait,
    inputIndex: 1,
    inputSelectors: ["input#uploadVerCoverButton"],
    labels: ["上传竖版图片", "上传竖版封面"],
  }, options);
  await uploadCover(page, {
    description: "榜单封面",
    file: covers.ranking,
    inputIndex: 2,
    inputSelectors: [
      "input#uploadRankCoverButton",
      "input#uploadRankingCoverButton",
      '[data-field-name="ranking_cover"] input[type="file"]',
    ],
    uploadDialogTitle: /榜单封面图/u,
    uploadDialogInputSelectors: ["input#uploadRanklistCoverButton"],
    triggerSelectors: ['[dt-mpid="cover_ranklist_pick"]'],
    labels: ["上传榜单封面图", "上传榜单封面", "榜单封面图", "榜单封面"],
  }, options);
  await uploadCover(page, {
    automaticExpansionSelector: 'div[class*="_uploadCoverButtonWrap_"][style*="width: 178px"]',
    description: "横版卡片图",
    file: covers.card,
    inputIndex: 3,
    inputSelectors: [
      "input#uploadHorCardButton",
      "input#uploadCardCoverButton",
      '[data-field-name="horizontal_card"] input[type="file"]',
    ],
    uploadDialogTitle: /横版卡片(?:图|封面)/u,
    uploadDialogInputSelectors: ["input#uploadFiveFourCoverButton"],
    triggerSelectors: [
      'div[class*="_uploadCoverButtonWrap_"][style*="width: 178px"] > div[class*="_button_"]',
      '[dt-mpid="cover_5_4_pick"]',
      'div[class*="_uploadCoverButtonWrap_"]:has-text("上传横版卡片图") [class*="_button_"]',
    ],
    labels: ["上传横版卡片图", "上传横版卡片", "横版卡片图", "横版卡片"],
  }, options);

  if (await description.inputValue() !== metadata.summary) throw new Error("上传封面后简介发生变化，已停止提交");
}

export async function fillTencentHuolongFirstPage(
  page: Page,
  task: ClaimedTencentHuolongDramaTask,
  metadata: TencentHuolongCreativeMetadata & { summary: string },
  covers: TencentHuolongCoverFiles,
  options: TencentHuolongRuntimeOptions,
) {
  const wizard = await page.getByText("专辑资料", { exact: true }).filter({ visible: true }).count() > 0
    && await page.getByText("发布配置", { exact: true }).filter({ visible: true }).count() > 0;
  const { keywords } = metadata;
  await fillTencentHuolongAlbumDetails(page, task, metadata, covers, options);
  await fillTencentHuolongAiCreationDeclaration(page, options, task.playlet.aiProductionProofFiles);

  await checkNamedRadio(page, "is_ai_real_person_short_drama", task.playlet.isAiRealPersonShortDrama === "是" ? 0 : 1);
  if (wizard) await checkNamedRadio(page, "is_content_continuous", 0);
  await chooseTheme(page, task.playlet.themeType, options);
  if (task.playlet.isAiRealPersonShortDrama === "是") {
    await fillTencentHuolongPeriod(page, metadata);
    if (keywords.length < 2) throw new Error("TENCENT_HUOLONG_DRAMA_KEYWORDS_REQUIRED");
    await selectTencentHuolongKeywords(
      page,
      [keywords[0]!, keywords[1]!],
      options,
    );
  }

  await page.locator('[data-field-name="total_episode"] input[type="number"]').fill(String(task.playlet.episodeCount));
  await checkNamedRadio(page, "is_adapted_from_ip", 1);

  if (wizard) await advanceTencentHuolongWizard(page, "micro_series_mode", options);
  await clickFieldOption(page, "micro_series_mode", "非独家首播");
  await clickFieldOption(page, "distribution_platform", "火龙漫剧+腾讯视频");
  await clickFieldOption(page, "kairos_pay_mode", "免费");
  await clickFieldOption(page, "pay_model", "免费");
  await checkRadioByFieldName(page, "auth_duration", 0);
  await checkRadioByFieldName(page, "aboard_area_limit", 2);
  const broadcastRight = page.locator('[data-field-name="granted_rights"] input[type="checkbox"][name="广播权"]');
  await checkCustomControl(page, broadcastRight, "granted_rights=广播权");

  if (wizard) await advanceTencentHuolongWizard(page, "budget_str", options);
  await page.locator('[data-field-name="budget_str"] input[type="number"]').fill("1");
  await checkNamedRadio(page, "is_cp_key_record", 1);
  await checkRadioByFieldName(page, "has_own_copyright", 1);

  await uploadFilesByFieldName(
    page,
    "ohter_micro_cover_costing",
    "成本配置分析（承诺函）",
    task.playlet.costAnalysisFiles,
    options,
  );
  await uploadFilesByFieldName(
    page,
    "rights_supplementary_files",
    "版权证明文件",
    task.playlet.copyrightProofFiles,
    options,
  );
  await fillTencentHuolongNonInfringementCommitment(page, options, task.playlet.nonInfringementCommitmentFiles);
  await uploadFilesByFieldName(
    page,
    "source_file_screenshot_files",
    "生成过程和工程文件截图",
    task.playlet.productionProcessFiles,
    options,
  );

  if (wizard) await advanceTencentHuolongWizard(page, "is_end_update", options);
  await checkNamedRadio(page, "is_end_update", 0);
  await page.locator('[data-field-name="micro_series_duration"] input[type="number"]').fill("1");
  log(options, "[tencent-huolong-drama] 专辑资料、合作信息、资质文件和发布配置已填写");
}

function wizardStepError(field: string, message: string, cause: unknown) {
  const label = `TENCENT_HUOLONG_DRAMA_WIZARD_STEP_NOT_READY: field=${field}`;
  // Report the site's validation message in place of the subsequent wait timeout.
  return message ? new Error(`${label}; ${message}`) : new Error(label, { cause });
}

export async function advanceTencentHuolongWizard(
  page: Page,
  expectedField: string,
  options: TencentHuolongRuntimeOptions,
  timeout = 20_000,
) {
  const next = page.getByRole("button", { name: "下一步", exact: true }).filter({ visible: true });
  const target = page.locator(`[data-field-name="${expectedField}"]`).filter({ visible: true }).first();
  const repairableError = page.locator('[class*="error"],[role="alert"]').filter({
    visible: true, hasText: /副标题.{0,12}特殊字符|内容简介包含敏感词/u,
  }).first();
  await next.click({ timeout });
  try {
    if (expectedField === "micro_series_mode") {
      await target.or(repairableError).first().waitFor({ state: "visible", timeout });
      if (!await target.isVisible() && await repairableError.isVisible()) {
        const reason = await repairableError.innerText({ timeout });
        const isSummary = /内容简介包含敏感词/u.test(reason);
        const field = isSummary ? "user_description" : "second_title";
        const label = isSummary ? "内容简介" : "副标题";
        const input = page.locator(`[data-field-name="${field}"] :is(input,textarea)`).filter({ visible: true }).first();
        const value = await input.inputValue({ timeout });
        const repaired = isSummary ? await repairTencentHuolongSummary(value, options, reason)
          : await repairTencentHuolongSubtitle(value, options, reason);
        if (!await target.isVisible()) {
          await input.fill(repaired, { timeout });
          if (await input.inputValue() !== repaired) throw new Error(`${label}修复值未写入`);
          log(options, `[tencent-huolong-drama] 已修复${label}，重新校验专辑资料`);
          await next.click({ timeout });
        }
      }
    }
    await target.waitFor({ state: "visible", timeout });
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith("TEXT_REPAIR_FAILED")) throw cause;
    throw wizardStepError(expectedField, await visibleFormErrorMessage(page), cause);
  }
  log(options, `[tencent-huolong-drama] 已进入下一步：${expectedField}`);
}

async function confirmAuthorizationContract(
  page: Page,
  dialog: Locator,
  options: TencentHuolongRuntimeOptions,
) {
  log(options, "[tencent-huolong-drama] 检测到确认合同弹窗");
  const agreement = dialog.locator('input[type="checkbox"]').first();
  await checkCustomControl(page, agreement, "确认同意授权合作合同");

  const confirm = dialog.getByRole("button", { name: /^(?:确认|确定)$/u })
    .filter({ visible: true })
    .last();
  await confirm.waitFor({ state: "visible", timeout: 10_000 });
  const enableDeadline = Date.now() + 10_000;
  while (!await confirm.isEnabled().catch(() => false) && Date.now() < enableDeadline) {
    await page.waitForTimeout(100);
  }
  if (!await agreement.isChecked().catch(() => false) || !await confirm.isEnabled().catch(() => false)) {
    throw new Error("TENCENT_HUOLONG_DRAMA_CONTRACT_AGREEMENT_NOT_CONFIRMED");
  }

  await confirm.click({ timeout: 15_000 });
  await dialog.waitFor({ state: "hidden", timeout: 60_000 });
  log(options, "[tencent-huolong-drama] 授权合作合同已确认");
}

const albumOrigin = new URL(TENCENT_HUOLONG_DRAMA_ADD_URL).origin;

function batchUploadCid(url: URL) {
  if (url.origin !== albumOrigin || url.pathname !== "/kairos/publish/cid/vid"
    || url.searchParams.get("batch") !== "1" || (url.searchParams.get("video_type") ?? "1") !== "1") return undefined;
  const cid = url.searchParams.get("cid");
  return cid && /^[a-zA-Z0-9_-]+$/.test(cid) ? cid : undefined;
}

async function visibleFormErrorMessage(page: Page) {
  const errors = await page.locator('[class*="error"],[role="alert"]')
    .filter({ visible: true })
    .allInnerTexts();
  return errors
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("；");
}

async function waitForVideoUploadControl(page: Page, timeoutMs: number, expectedCid?: string) {
  const onUploader = () => {
    const cid = batchUploadCid(new URL(page.url()));
    return Boolean(cid && (!expectedCid || cid === expectedCid));
  };
  const input = page.locator("#VideoUploader-UploadButton").first();
  const localUpload = page.getByText("本地上传", { exact: true }).filter({ visible: true }).first();
  const deadline = Date.now() + timeoutMs;
  let localUploadClicked = false;
  while (Date.now() < deadline) {
    if (onUploader() && await input.count() > 0) return true;
    if (onUploader() && !localUploadClicked && await localUpload.isVisible().catch(() => false)) {
      await localUpload.click({ timeout: 10_000 });
      localUploadClicked = true;
    }
    await page.waitForTimeout(200);
  }
  return onUploader() && await input.count() > 0;
}

type AlbumCreationResult = { cid?: string; error?: string };

function albumSubmitOperation(request: Request) {
  const url = new URL(request.url());
  if (request.method() !== "POST"
    || !["https://pbaccess.video.qq.com", "https://access.v.qq.com", albumOrigin].includes(url.origin)) return;
  switch (url.pathname) {
    case "/trpc.creator_center.cover_cooperation.CoverManagement/PreviewCidContract": return "合同预览";
    case "/trpc.creator_center.cover_cooperation.CoverManagement/CreateCover": return "创建专辑";
  }
}

async function readAlbumCreation(response: Response, operation: string): Promise<AlbumCreationResult> {
  const body = await response.json().catch(() => null);
  if (!response.ok() || body?.code != null && Number(body.code) !== 0 || body?.ret != null && Number(body.ret) !== 0) {
    const reason = body?.msg || body?.message || body?.errmsg || body?.errMsg || "";
    return { error: `${operation}接口 HTTP ${response.status()}，code=${body?.code ?? "-"}，ret=${body?.ret ?? "-"} ${String(reason).slice(0, 300)}` };
  }
  const cid = operation === "创建专辑" && body?.data?.cid;
  return typeof cid === "string" && /^[a-zA-Z0-9_-]+$/.test(cid) ? { cid } : {};
}

export async function ensureTencentHuolongVideoUploadStep(
  page: Page,
  options: TencentHuolongRuntimeOptions,
  initialWaitMs = 20_000,
  confirmedCid?: string,
) {
  if (await waitForVideoUploadControl(page, initialWaitMs, confirmedCid)) return;

  const errorBeforeRefresh = await visibleFormErrorMessage(page);
  if (errorBeforeRefresh) {
    throw new Error(`TENCENT_HUOLONG_DRAMA_FORM_INVALID: ${errorBeforeRefresh}`);
  }

  let upload = new URL(page.url());
  const currentCid = batchUploadCid(upload);
  const cid = confirmedCid ?? currentCid;
  if (!cid) {
    throw new Error("TENCENT_HUOLONG_DRAMA_ALBUM_SUBMIT_UNCONFIRMED: 未收到新专辑编号，已保留当前页面");
  }
  if (currentCid !== cid) {
    upload = new URL("/kairos/publish/cid/vid", albumOrigin);
    upload.search = new URLSearchParams({ batch: "1", cid, video_type: "1", from: "detail" }).toString();
  }

  log(options, `[tencent-huolong-drama] 打开已确认的专辑上传页：${cid}`);
  await page.goto(upload.href, { waitUntil: "domcontentloaded", timeout: 60_000 });
  if (await waitForVideoUploadControl(page, 60_000, cid)) return;
  const message = await visibleFormErrorMessage(page);
  throw new Error(`TENCENT_HUOLONG_DRAMA_VIDEO_UPLOAD_STEP_NOT_READY: cid=${cid}，上传控件未出现。${message}`);
}

export async function submitAndOpenVideoStep(page: Page, options: TencentHuolongRuntimeOptions) {
  const wizardSubmit = page.locator('button[dt-mpid="form_submit_click"]').filter({ visible: true });
  const button = await wizardSubmit.count() > 0 ? wizardSubmit
    : page.getByRole("button", { name: /^提交并添加(?:视频|合同)$/u }).filter({ visible: true });
  const dialog = page.getByRole("dialog").filter({ hasText: "确认合同", visible: true }).last();
  let requested = false;
  let previewRequested = false;
  let redirectCid: string | undefined;
  let receipt: AlbumCreationResult | undefined;
  const onNavigation = (frame: Frame) => {
    if (frame === page.mainFrame()) redirectCid ??= batchUploadCid(new URL(frame.url()));
  };
  const onRequest = (request: Request) => {
    const operation = albumSubmitOperation(request);
    if (operation === "创建专辑") requested = true;
    if (operation === "合同预览") previewRequested = true;
  };
  const onResponse = async (response: Response) => {
    const operation = albumSubmitOperation(response.request());
    if (!operation) return;
    const result = await readAlbumCreation(response, operation);
    if (operation === "创建专辑" || result.error) receipt = result;
  };
  const onFailure = (request: Request) => {
    const operation = albumSubmitOperation(request);
    if (operation) receipt = { error: `${operation}请求失败：${request.failure()?.errorText ?? "网络中断"}` };
  };
  page.on("framenavigated", onNavigation);
  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onFailure);
  let confirmed = false;
  try {
    await button.click({ timeout: 20_000 });
    let deadline = Date.now() + 90_000;
    while (true) {
      if (receipt?.error) throw new Error(`TENCENT_HUOLONG_DRAMA_ALBUM_SUBMIT_FAILED: ${receipt.error}`);
      redirectCid ??= batchUploadCid(new URL(page.url()));
      if (receipt?.cid || redirectCid) break;
      const message = await visibleFormErrorMessage(page);
      if (message) throw new Error(`TENCENT_HUOLONG_DRAMA_FORM_INVALID: ${message}`);
      if (!confirmed && await dialog.isVisible()) {
        await confirmAuthorizationContract(page, dialog, options);
        confirmed = true;
        deadline = Date.now() + 90_000;
      }
      if (Date.now() >= deadline) {
        const api = receipt ? "接口已返回但缺少编号" : requested ? "请求已发出，未收到回执" : previewRequested ? "已请求合同预览，未观察到创建请求" : "未观察到合同预览或创建请求";
        throw new Error(`TENCENT_HUOLONG_DRAMA_ALBUM_SUBMIT_UNCONFIRMED: 合同弹窗${confirmed ? "已确认" : "未观察到"}；${api}，已保留当前页面`);
      }
      await page.waitForTimeout(250);
    }
    const confirmedCid = receipt?.cid ?? redirectCid;
    const alreadyRedirected = batchUploadCid(new URL(page.url())) === confirmedCid;
    await ensureTencentHuolongVideoUploadStep(page, options, alreadyRedirected ? 20_000 : 0, confirmedCid);
  } finally {
    page.off("framenavigated", onNavigation);
    page.off("request", onRequest);
    page.off("response", onResponse);
    page.off("requestfailed", onFailure);
  }
  log(options, "[tencent-huolong-drama] 已进入添加视频页面");
}

export async function submitTencentHuolongVideos(
  page: Page,
  options: TencentHuolongRuntimeOptions,
  expected: { cid: string; saved: number; total: number },
  successTimeoutMs = 60_000,
) {
  const observer = observeEpisodeSubmit(page, expected);
  let verified = false;
  try {
    const saved = await submitAndVerifyEpisodes(page, options, observer.trace, successTimeoutMs);
    verified = true;
    return saved;
  } finally {
    await observer.stop(verified);
  }
}

// Read the persisted album in the same login session without disturbing the
// upload form (including its failure diagnostics) unless the save is verified.
async function reconcileEpisodeSubmit(page: Page, uploadUrl: URL, expected: EpisodeSubmitTrace, timeout: number) {
  if (uploadUrl.pathname !== "/kairos/publish/cid/vid" || uploadUrl.searchParams.get("cid") !== expected.cid) return;
  const detail = new URL(`/kairos/list/${encodeURIComponent(expected.cid)}`, uploadUrl.origin);
  detail.searchParams.set("cover_type", "3");
  let probe: Page | undefined;
  try {
    probe = await page.context().newPage();
    await probe.goto(detail.href, { waitUntil: "domcontentloaded", timeout });
    const deadline = Date.now() + timeout;
    do {
      const state = await probe.evaluate(() => {
        const text = document.body.innerText;
        const match = text.match(/专辑正片数[：:]\s*(\d+)\s*\/\s*(\d+)/u);
        return { url: location.href, saved: Number(match?.[1]), total: Number(match?.[2]), inReview: text.includes("专辑内容审核中") };
      });
      const url = new URL(state.url);
      if (url.origin !== detail.origin || url.pathname.replace(/\/$/, "") !== detail.pathname) {
        expected.detailCheckError = "专辑详情页地址变化";
        return;
      }
      if (Number.isFinite(state.saved)) {
        const counts = `${state.saved}/${state.total}`;
        if (expected.detailCounts && counts !== expected.detailCounts) expected.detailCountsChanged = true;
        expected.detailCounts = counts;
      }
      const complete = state.saved === expected.total && state.inReview;
      const batchSaved = expected.saved < expected.total && state.saved === expected.saved;
      if (state.total === expected.total && (batchSaved || complete)) {
        await page.goto(detail.href, { waitUntil: "domcontentloaded", timeout });
        return state.saved;
      }
      await probe.waitForTimeout(200);
    } while (Date.now() < deadline);
  } catch (error) {
    expected.detailCheckError = String(error);
  } finally {
    await probe?.close().catch(() => undefined);
  }
}

async function submitAndVerifyEpisodes(page: Page, options: TencentHuolongRuntimeOptions, expected: EpisodeSubmitTrace, successTimeoutMs: number) {
  const uploadUrl = new URL(page.url());
  const origin = uploadUrl.origin;
  const postSubmitSettleMs = 10_000;
  const preciseSubmit = page.locator('button[dt-mpid="video_submit_click"]').filter({ visible: true });
  const submit = await preciseSubmit.count() > 0
    ? preciseSubmit.last()
    : page.getByRole("button", { name: "提交", exact: true }).filter({ visible: true }).last();
  await submit.waitFor({ state: "visible", timeout: 30_000 });
  const submitEnableDeadline = Date.now() + 30_000;
  while (!await submit.isEnabled().catch(() => false) && Date.now() < submitEnableDeadline) {
    await page.waitForTimeout(200);
  }
  if (!await submit.isEnabled().catch(() => false)) {
    throw new Error("TENCENT_HUOLONG_DRAMA_VIDEO_SUBMIT_DISABLED");
  }
  log(options, "[tencent-huolong-drama] 剧集视频上传完成，准备点击提交");
  expected.submitAttemptedAt = new Date().toISOString();
  await submit.click({ timeout: 30_000 });
  expected.submitClickedAt = new Date().toISOString();
  let finalSubmitClickedAt = Date.now();
  log(options, "[tencent-huolong-drama] 已点击剧集视频提交按钮");

  const continueSubmit = page.getByRole("button", { name: "继续提交", exact: true }).filter({ visible: true });
  let confirmed = false;
  let saved: number | undefined;
  let apiError = "";
  let lastMessage = "";
  let lastCount = "";
  let deadline = Date.now() + successTimeoutMs;
  do {
    const state = await page.evaluate(() => {
      const counts = document.body.innerText.match(/专辑正片数[：:]\s*(\d+)\s*\/\s*(\d+)/u);
      const messages = Array.from(document.querySelectorAll<HTMLElement>(
        '[role="alert"],[role="dialog"],[class*="error" i],[class*="toast" i],[class*="message" i]',
      )).filter(node => node.getClientRects().length && getComputedStyle(node).visibility !== "hidden")
        .map(node => node.innerText.trim())
        .filter(text => text && text.length < 500 && /提交失败|发布失败|上传失败|网络波动|存在错误|请检查填写内容|请删除后重新上传|不符合|必填/u.test(text));
      return { url: location.href, counts: counts?.slice(1), message: [...new Set(messages)].join("；") };
    }).catch(error => {
      if (/Execution context was destroyed|Cannot find context/u.test(String(error))) return null;
      throw error;
    });
    if (state) {
      const current = new URL(state.url);
      if (current.origin === origin && current.pathname.replace(/\/$/, "") === `/kairos/list/${expected.cid}` && state.counts) {
        lastCount = state.counts.join("/");
        if (Number(state.counts[0]) === expected.saved && Number(state.counts[1]) === expected.total) {
          saved = expected.saved;
          break;
        }
      }
      if (state.message) expected.pageError = lastMessage = state.message;
      const attempt = expected.attempts[expected.attempts.length - 1];
      if (attempt && (Number(attempt.code ?? 0) !== 0 || Number(attempt.ret ?? 0) !== 0 || (attempt.httpStatus ?? 0) >= 400)) {
        apiError = `HTTP ${attempt.httpStatus}，code=${attempt.code ?? "无"}，ret=${attempt.ret ?? "无"}；${attempt.message || lastMessage || "腾讯提交接口返回失败"}`;
        break;
      }
      if (!confirmed && await continueSubmit.last().isVisible()) {
        expected.confirmationSeenAt = new Date().toISOString();
        expected.confirmationAttemptedAt = new Date().toISOString();
        await continueSubmit.last().click({ timeout: 5_000 });
        expected.confirmationClickedAt = new Date().toISOString();
        confirmed = true;
        finalSubmitClickedAt = Date.now();
        deadline = finalSubmitClickedAt + successTimeoutMs;
        log(options, "[tencent-huolong-drama] 已确认发布提醒，正在核对本批保存集数");
      }
    }
    await page.waitForTimeout(150);
  } while (Date.now() < deadline);
  if (saved === undefined) {
    saved = await reconcileEpisodeSubmit(page, uploadUrl, expected, Math.min(successTimeoutMs, 15_000));
  }
  if (saved === undefined) {
    const detail = apiError || lastMessage || await visibleFormErrorMessage(page);
    lastCount = expected.detailCounts ?? lastCount;
    throw new Error(`TENCENT_HUOLONG_DRAMA_VIDEO_SUBMIT_FAILED: cid=${expected.cid}，预期已保存${expected.saved}/${expected.total}集；`
      + `${confirmed ? "已点击继续提交" : "未出现可操作的继续提交按钮"}；`
      + `${detail || "等待保存结果超时"}${lastCount ? `；详情页显示${lastCount}集` : ""}；${page.url()}`);
  }
  const remainingSettleMs = postSubmitSettleMs - (Date.now() - finalSubmitClickedAt);
  if (remainingSettleMs > 0) {
    log(
      options,
      `[tencent-huolong-drama] 已检测到提交成功，继续保留任务标签页${Math.ceil(remainingSettleMs / 1_000)}秒`,
    );
    await page.waitForTimeout(remainingSettleMs);
  }
  log(options, `[tencent-huolong-drama] 已核实专辑详情：${expected.cid} 已保存${saved}/${expected.total}集`);
  return saved;
}
