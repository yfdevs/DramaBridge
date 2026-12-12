import { fillTaobaoGuaranteePlan } from "./guarantee-plan.js";
import type { Locator, Page, Response } from "playwright";
import { TAOBAO_DRAMA_FIXED_FIELDS, TAOBAO_DRAMA_HOME_URL, TAOBAO_DRAMA_LOGIN_URL, TAOBAO_DRAMA_MIN_SETTLE_MS } from "../shared/constants.js";
import { errorLog, log } from "../shared/logger.js";
import type { TaobaoCollectionMetadata, TaobaoDramaRuntimeOptions } from "../shared/types.js";
import { isTaobaoCreatorSuccessNavigation, waitForTaobaoPage } from "./browser-session.js";
import {
  runWithTaobaoVerificationRetry,
  waitForTaobaoHumanVerification,
} from "./human-verification.js";

const exactFieldContainerClasses = ["next-form-item", "ant-form-item", "tbd-form-item", "semi-form-field"];
const fieldControlPredicate =
  ".//input or .//textarea or .//button or .//*[@role='combobox'] or " +
  ".//*[@role='radio'] or .//*[@role='checkbox']";
const validationSelector = ".next-form-item-help:visible, .ant-form-item-explain-error:visible, .tbd-form-item-explain-error:visible, .semi-form-field-error-message:visible, [class*='formError']:visible, [class*='form-error']:visible";

function escaped(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function exactText(value: string) {
  return new RegExp(`^\\s*${escaped(value)}\\s*$`);
}

function fieldLabelText(value: string) {
  return new RegExp(`^\\s*\\*?\\s*${escaped(value)}(?:\\s|最低|查看|创建后|请及时|$)`);
}

async function firstVisible(candidates: Locator[]) {
  for (const candidate of candidates) {
    const locator = candidate.filter({ visible: true }).first();
    if (await locator.isVisible({ timeout: 400 }).catch(() => false)) return locator;
  }
  return null;
}

async function fieldContainer(page: Page, labels: string[]) {
  for (const label of labels) {
    const labelPattern = new RegExp(`^\\s*\\*?\\s*${escaped(label)}\\s*\\*?\\s*$`);
    const text = await firstVisible([
      page.locator("label").filter({ hasText: fieldLabelText(label) }),
      page.getByText(labelPattern).last(),
    ]);
    if (!text) continue;
    const known = text.locator(`xpath=ancestor::*[${exactFieldContainerClasses
      .map((className) =>
        `contains(concat(' ', normalize-space(@class), ' '), ' ${className} ')`)
      .join(" or ")}][1]`);
    if (await known.count()) return known;
    const custom = text.locator(
      `xpath=ancestor::*[(contains(@class, 'formItem') or contains(@class, 'FormItem') or ` +
      `contains(@class, 'form-item') or contains(@class, 'form-field')) and (${fieldControlPredicate})][1]`,
    );
    if (await custom.count()) return custom;
    const nearby = text.locator("xpath=ancestor::div[.//input or .//textarea or .//button][1]");
    if (await nearby.count()) return nearby;
  }
  throw new Error(`TAOBAO_DRAMA_FIELD_NOT_FOUND: labels=${labels.join("|")}`);
}

async function fillTextField(page: Page, labels: string[], value: string) {
  const labeledInput = await firstVisible(labels.map((label) =>
    page.getByLabel(fieldLabelText(label))
  ));
  if (labeledInput) {
    await labeledInput.scrollIntoViewIfNeeded({ timeout: 10_000 });
    await labeledInput.fill(value, { timeout: 30_000 });
    await labeledInput.press("Tab").catch(() => undefined);
    return;
  }
  const container = await fieldContainer(page, labels);
  const input = await firstVisible([
    container.locator("input:not([type='radio']):not([type='checkbox']):not([type='file'])"),
    container.locator("textarea"),
  ]);
  if (!input) throw new Error(`TAOBAO_DRAMA_TEXTBOX_NOT_FOUND: labels=${labels.join("|")}`);
  await input.scrollIntoViewIfNeeded({ timeout: 10_000 });
  await input.fill(value, { timeout: 30_000 });
  await input.press("Tab").catch(() => undefined);
}

async function visiblePopupOption(page: Page, value: string, timeoutMs = 0) {
  const candidates = [
    page.getByRole("option", { name: exactText(value) }),
    page.locator("[role='menuitem'], [role='checkbox']").filter({ hasText: exactText(value) }),
    page.locator(".next-menu-item, .ant-select-item-option, .semi-select-option")
      .filter({ hasText: exactText(value) }),
    page.locator("[class*='dialog-tag--']")
      .filter({ has: page.locator("[class*='dialog-tag-label']").filter({ hasText: exactText(value) }) }),
  ];
  if (timeoutMs > 0) {
    await candidates.reduce((all, candidate) => all.or(candidate))
      .filter({ visible: true }).first()
      .waitFor({ state: "visible", timeout: timeoutMs }).catch(() => undefined);
  }
  return firstVisible(candidates);
}

async function fieldTrigger(container: Locator) {
  return firstVisible([
    container.locator("[role='combobox']"),
    container.locator(".next-select, .ant-select, .semi-select"),
    container.locator("[class*='select-trigger']"),
    container.getByText(/^\s*选择\s*$/),
    container.locator("input:not([type='hidden']):not([type='file'])"),
    container.locator("button"),
  ]);
}

export async function selectFieldValue(page: Page, labels: string[], value: string, multi = false) {
  const container = await fieldContainer(page, labels);
  const nativeControl = await firstVisible([
    container.getByRole("radio", { name: exactText(value) }),
    container.getByRole("checkbox", { name: exactText(value) }),
  ]);
  if (nativeControl) {
    await nativeControl.setChecked(true, { timeout: 15_000 });
    return;
  }
  // Fusion's radio text is a sibling of the input, so it may have no accessible
  // name. Resolve the wrapper before treating its input as a dropdown trigger.
  const radioWrapper = await firstVisible([
    container.locator(".next-radio-wrapper, .ant-radio-wrapper, .tbd-radio-wrapper, .semi-radio")
      .filter({ hasText: exactText(value) }),
  ]);
  if (radioWrapper) {
    const radio = radioWrapper.locator("input[type='radio']");
    if (!await radio.isChecked()) {
      await radioWrapper.click({ timeout: 15_000 });
      await radio.waitFor({ state: "attached", timeout: 5_000 });
      if (!await radio.isChecked()) {
        throw new Error(`TAOBAO_DRAMA_SELECT_NOT_CONFIRMED: labels=${labels.join("|")} value=${value}`);
      }
    }
    return;
  }
  const trigger = await fieldTrigger(container);
  if (!trigger) {
    const inlineControl = await firstVisible([
      container.locator("[role='radio'], [role='checkbox'], label, button").filter({ hasText: exactText(value) }),
      container.getByText(exactText(value)),
    ]);
    if (!inlineControl) throw new Error(`TAOBAO_DRAMA_SELECT_NOT_FOUND: labels=${labels.join("|")}`);
    await inlineControl.click({ timeout: 15_000 });
    return;
  }
  if (multi) {
    const selected = await firstVisible([
      container.locator("[aria-selected='true'], [data-selected='true'], [class*='selected'], [class*='selection-item'], [class*='tag']")
        .filter({ hasText: exactText(value) }),
    ]);
    if (selected) return;
    const alreadyOpenOption = await visiblePopupOption(page, value);
    if (alreadyOpenOption) {
      await alreadyOpenOption.click({ timeout: 15_000 });
      return;
    }
  }
  await trigger.scrollIntoViewIfNeeded({ timeout: 10_000 });
  await trigger.click({ timeout: 15_000 });
  const option = await visiblePopupOption(page, value, 15_000);
  if (!option) throw new Error(`TAOBAO_DRAMA_SELECT_OPTION_NOT_FOUND: labels=${labels.join("|")} value=${value}`);
  await option.waitFor({ state: "visible", timeout: 15_000 });
  await option.click({ timeout: 15_000 });
  if (!multi) await page.keyboard.press("Escape").catch(() => undefined);
}

export async function selectTaobaoDramaCollectionTags(page: Page, values: string[]) {
  const labels = ["短剧标签", "标签"];
  const container = await fieldContainer(page, labels);
  const pending: string[] = [];
  for (const value of [...new Set(values)]) {
    const selected = await firstVisible([
      container.locator("[aria-selected='true'], [data-selected='true'], [class*='selected'], [class*='selection-item'], [class*='tag']")
        .filter({ hasText: exactText(value) }),
    ]);
    if (!selected) pending.push(value);
  }
  if (!pending.length) return;

  const trigger = await fieldTrigger(container);
  if (!trigger) throw new Error(`TAOBAO_DRAMA_SELECT_NOT_FOUND: labels=${labels.join("|")}`);
  await trigger.scrollIntoViewIfNeeded({ timeout: 10_000 });
  await trigger.click({ timeout: 15_000 });

  // The current Taobao picker is mounted asynchronously after the trigger click.
  // Waiting for the requested label also keeps the legacy dropdown fallback fast.
  await page.getByText(exactText(pending[0]!)).filter({ visible: true }).first()
    .waitFor({ state: "visible", timeout: 15_000 })
    .catch(() => undefined);

  const dialog = await firstVisible([
    page.locator(".next-dialog:visible, .ant-modal:visible, .semi-modal:visible, [role='dialog']:visible")
      .filter({ has: page.locator("[class*='dialog-group-title']") }),
    page.locator("[class*='dialog-content']:visible").locator("xpath=.."),
  ]);
  if (!dialog) {
    for (const value of pending) {
      const option = await visiblePopupOption(page, value);
      if (!option) throw new Error(`TAOBAO_DRAMA_SELECT_OPTION_NOT_FOUND: labels=${labels.join("|")} value=${value}`);
      await option.click({ timeout: 15_000 });
    }
    await page.keyboard.press("Escape").catch(() => undefined);
    return;
  }

  for (const value of pending) {
    const label = dialog.locator("[class*='dialog-tag-label']").filter({ hasText: exactText(value) }).first();
    if (!await label.isVisible({ timeout: 2_000 }).catch(() => false)) {
      throw new Error(`TAOBAO_DRAMA_SELECT_OPTION_NOT_FOUND: labels=${labels.join("|")} value=${value}`);
    }
    const tag = label.locator("xpath=ancestor::*[contains(@class, 'dialog-tag--')][1]");
    await (await tag.count() ? tag : label).click({ timeout: 15_000 });
  }

  const confirm = await firstVisible([
    // The new tbd/Ant Design modal inserts a space between two Chinese
    // characters ("确 认"); the old Fusion button used "确认".
    dialog.getByRole("button", { name: /^\s*(?:确\s*定|确\s*认|完\s*成|保\s*存)\s*$/ }),
    dialog.locator("button[class*='dialog-confirm-btn']"),
  ]);
  if (!confirm) throw new Error("TAOBAO_DRAMA_TAG_DIALOG_CONFIRM_NOT_FOUND");
  await confirm.click({ timeout: 15_000 });
  await dialog.waitFor({ state: "hidden", timeout: 15_000 });
}

class TaobaoCoverImageInfoError extends Error {}

export async function uploadTaobaoCollectionCover(page: Page, coverFile: string, options: TaobaoDramaRuntimeOptions = {}) {
  const codes = new Set<string>();
  const trackResponse = (response: Response) => {
    const url = new URL(response.url());
    if (!/(?:^|\.)(?:taobao|taobaocdn|alicdn)\.com$/i.test(url.hostname)
      || !/image|picture|upload|picspace/i.test(url.hostname + url.pathname)) return;
    codes.add(`HTTP ${response.status()}`);
  };
  page.on("response", trackResponse);
  try {
    await selectTaobaoCollectionCover(page, coverFile, options);
  } catch (error) {
    if (!(error instanceof TaobaoCoverImageInfoError)) throw error;
    throw new TaobaoCoverImageInfoError(`TAOBAO_DRAMA_COVER_IMAGE_INFO_FAILED: ${error.message}。图片相关请求：${[...codes].join("、") || "未观察到返回码"}`);
  } finally {
    page.off("response", trackResponse);
  }
}

async function selectTaobaoCollectionCover(page: Page, coverFile: string, options: TaobaoDramaRuntimeOptions) {
  const dialogs = page.locator(".next-dialog, .ant-modal, .semi-modal, [role='dialog']");
  const pickerError = dialogs.getByText(/获取图片信息失败/).filter({ visible: true }).first();
  async function waitForPickerState(target: Locator, timeout: number) {
    const ready = await target.or(pickerError).filter({ visible: true }).first()
      .waitFor({ state: "visible", timeout }).then(() => true, () => false);
    if (await pickerError.isVisible()) throw new TaobaoCoverImageInfoError((await pickerError.innerText()).trim());
    return ready;
  }
  const container = await fieldContainer(page, ["封面", "合集封面", "短剧封面"]);
  // An edit form can already contain the previous cover. It must not make a
  // failed replacement look successful.
  const previousImages = await container.locator("img:visible").evaluateAll(images =>
    images.map(image => (image as HTMLImageElement).currentSrc || (image as HTMLImageElement).src));
  const hasAppliedCover = () => container.locator("img:visible").evaluateAll((images, previous) =>
    images.some(element => {
      const image = element as HTMLImageElement;
      return image.complete && image.naturalWidth > 0
        && !previous.includes(image.currentSrc || image.src);
    }), previousImages);
  const directInput = container.locator("input[type='file']:not([disabled])").first();
  let mediaDialog: Locator | null = null;
  if (await directInput.count()) {
    log(options, "[taobao-drama] 封面上传：向表单选择图片");
    await directInput.setInputFiles(coverFile, { timeout: 60_000 });
  } else {
    const trigger = await firstVisible([
      container.getByRole("button", { name: /^\s*(?:点击上传(?:合集|短剧)?封面|上传(?:合集|短剧)?封面|添加封面|更换封面)\s*$/ }),
      container.getByText(/^\s*添加封面\s*$/),
      container.locator("[class*='poster']"),
      container.locator("button"),
    ]);
    if (!trigger) throw new Error("TAOBAO_DRAMA_COVER_UPLOAD_TRIGGER_NOT_FOUND");
    log(options, "[taobao-drama] 封面上传：打开图片空间");
    await trigger.click({ timeout: 15_000 });

    mediaDialog = page
      .locator(".next-dialog, .ant-modal, .semi-modal, [role='dialog']")
      .filter({ has: page.getByRole("button", { name: /^\s*上传新图片\s*$/ }) })
      .last();
    if (!await waitForPickerState(mediaDialog, 30_000)) throw new Error("TAOBAO_DRAMA_COVER_PICKER_NOT_READY");

    const uploadInput = mediaDialog.locator("input[type='file']:not([disabled])").first();
    await uploadInput.waitFor({ state: "attached", timeout: 15_000 }).catch(() => undefined);
    if (await uploadInput.count()) {
      // Taobao's image-space button delegates to this hidden input. Setting it
      // directly is reliable and does not emit a Playwright filechooser event.
      log(options, "[taobao-drama] 封面上传：选择图片，等待裁剪窗口");
      await uploadInput.setInputFiles(coverFile, { timeout: 60_000 });
    } else {
      const uploadButton = mediaDialog.getByRole("button", { name: /^\s*上传新图片\s*$/ }).last();
      const chooserPromise = page.waitForEvent("filechooser", { timeout: 30_000 });
      await uploadButton.click({ timeout: 15_000 });
      const chooser = await chooserPromise;
      await chooser.setFiles(coverFile, { timeout: 60_000 });
    }
  }

  const cropDialog = page
    .locator(".next-dialog, .ant-modal, .semi-modal, [role='dialog']")
    .filter({ has: page.getByText(/^\s*裁剪图片\s*$/) })
    .last();
  const cropAppeared = await waitForPickerState(cropDialog, 60_000);
  if (cropAppeared) {
    await cropDialog.locator("canvas, img").first().waitFor({ state: "visible", timeout: 30_000 });
    log(options, "[taobao-drama] 封面上传：确认3:4裁剪，等待淘宝接收");
    await cropDialog.getByRole("button", { name: /^\s*(?:确\s*定|完\s*成|保\s*存)\s*$/ })
      .filter({ visible: true }).last().click({ timeout: 60_000 });
    const cropRejected = page.getByText(/图片尺寸不能小于/)
      .filter({ visible: true }).first();
    await Promise.race([
      cropDialog.waitFor({ state: "hidden", timeout: 60_000 }).then(() => "accepted" as const),
      cropRejected.waitFor({ state: "visible", timeout: 60_000 }).then(async () => {
        const message = await cropRejected.innerText();
        throw new Error(`TAOBAO_DRAMA_COVER_CROP_SIZE_REJECTED: ${message}；请使用大于最低尺寸的3:4封面（建议1440×1920）`);
      }),
    ]);
  } else if (mediaDialog) {
    throw new Error("TAOBAO_DRAMA_COVER_CROP_DIALOG_NOT_FOUND");
  }

  // Newer image space applies the cover and closes itself. Its exit animation
  // can outlive the crop dialog, so isVisible() alone is not a request to click.
  // Keep optional clicks short: a disappearing/covered button must not hide an
  // already successful upload behind Playwright's 60-second click retry.
  const deadline = Date.now() + 60_000;
  let confirmed = false;
  while (Date.now() < deadline) {
    if (await hasAppliedCover()) {
      log(options, "[taobao-drama] 封面上传完成，表单已回填");
      return;
    }
    if (await pickerError.isVisible()) throw new TaobaoCoverImageInfoError((await pickerError.innerText()).trim());
    if (mediaDialog && !confirmed && await mediaDialog.isVisible()) {
      const applyButton = mediaDialog.getByRole("button", { name: /^\s*(?:确\s*认|确\s*定)\s*$/ })
        .filter({ visible: true }).last();
      try {
        await applyButton.click({ trial: true, timeout: 750 });
        if (await hasAppliedCover()) continue;
        await applyButton.click({ timeout: 750 });
        confirmed = true;
        log(options, "[taobao-drama] 封面上传：已确认应用图片，等待表单回填");
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
        // Auto-apply can close the picker during either click. Recheck the
        // actual form result rather than treating that expected race as failure.
      }
    }
    await page.waitForTimeout(100);
  }
  throw new Error("TAOBAO_DRAMA_COVER_APPLY_TIMEOUT: 封面尚未回填，请检查图片窗口和上传结果");
}

async function renewCostUploadSession(taskPage: Page, options: TaobaoDramaRuntimeOptions) {
  const loginUrl = new URL(TAOBAO_DRAMA_LOGIN_URL);
  loginUrl.searchParams.set("redirectURL", TAOBAO_DRAMA_HOME_URL);
  const loginPage = await taskPage.context().newPage();
  const closeLogin = () => loginPage.close().catch(() => undefined);
  taskPage.once("close", closeLogin);
  try {
    if (taskPage.isClosed()) throw new Error("任务页面已关闭");
    log(options, "[taobao-drama] 成本材料签名会话过期，已保留创建表单，请在新标签页完成淘宝登录");
    await loginPage.bringToFront();
    await loginPage.goto(loginUrl.href, { waitUntil: "commit", timeout: 30_000 });
    if (new URL(loginPage.url()).hostname === loginUrl.hostname) {
      await options.onHumanVerificationRequired?.({ pages: [loginUrl.origin] });
    }
    await loginPage.waitForURL(url => url.protocol === "https:"
      && ["creator.guanghe.taobao.com", "creator.tiancheng.taobao.com"].includes(url.hostname)
      && url.pathname === "/page/unify/collection", { waitUntil: "domcontentloaded", timeout: 0 });
  } finally {
    taskPage.off("close", closeLogin);
    await closeLogin();
  }
  await taskPage.bringToFront();
}

export async function uploadTaobaoCostConfigMaterial(page: Page, file: string, options: TaobaoDramaRuntimeOptions = {}) {
  if (!file.trim()) {
    throw new Error("TAOBAO_DRAMA_COST_MATERIAL_REQUIRED: productionCost.proofFiles 不能为空");
  }
  // tbd renders the required marker as a real text node after choosing APPLY.
  // Fusion used a CSS marker, so an exact bare-label match stalls on tbd.
  await page.getByText(/^\s*\*?\s*成本(?:配置材料|合同)\s*\*?\s*$/).filter({ visible: true }).first()
    .waitFor({ state: "visible", timeout: 30_000 });
  const container = await fieldContainer(page, ["成本配置材料", "成本合同"]);
  const input = container.locator("input[type='file']:not([disabled])").first();
  const preview = container.locator("[class*='poster'] img[src]:visible").first();
  // Older versions render the same receipt directly under the upload control.
  const receipt = preview.or(container.locator(".next-upload-inner img[src]:visible").first()).first();
  log(options, "[taobao-drama] 成本材料上传：定位到上传控件，等待签名、文件上传和预览回填");
  const fieldError = container.locator(validationSelector).filter({ hasText: /失败|格式|过大|超出|不支持/ }).first();
  let sessionRenewed = false;
  let fileRetried = false;
  for (;;) {
    let signatureExpired = false;
    let requestFailure = "";
    const stages = new Map<string, string>();
    let storageHost = "";
    const observeResponse = async (response: Response) => {
      const url = new URL(response.url());
      const stage = /(?:^|\.)taobao\.com$/i.test(url.hostname)
        && url.pathname.match(/\/mtop\.alibaba\.ksr\.dramarecord\.(postsignature|fileurl)\.get\//i)?.[1];
      if (!stage) {
        if (response.request().method() === "POST" && (url.hostname === storageHost
          || /\.aliyuncs\.com$/i.test(url.hostname))) {
          stages.set("图片上传", `HTTP ${response.status()}`);
          if (response.status() >= 400) requestFailure = `图片上传 HTTP ${response.status()}`;
        }
        return;
      }
      const name = stage === "postsignature" ? "上传签名" : "预览地址";
      stages.set(name, `HTTP ${response.status()}`);
      const body = await response.json().catch(() => undefined);
      const codes: string = Array.isArray(body?.ret) ? body.ret.map((value: unknown) =>
        typeof value === "string" ? value.match(/^[A-Z][A-Z0-9_]{0,80}(?=::|$)/)?.[0] : undefined
      ).filter(Boolean).join(", ") : "";
      if (codes.split(", ").includes("FAIL_SYS_SESSION_EXPIRED")) signatureExpired = true;
      if (response.status() >= 400 || (codes && codes.split(", ").some(code => code !== "SUCCESS"))) {
        requestFailure = `${name} HTTP ${response.status()} ${codes}`.trim();
      }
      if (codes) stages.set(name, `HTTP ${response.status()} ${codes}`);
      log(options, `[taobao-drama] 成本材料上传：${name} HTTP ${response.status()} ${codes}`.trim());
      if (stage === "postsignature" && typeof body?.data?.model?.host === "string") {
        storageHost = body.data.model.host;
      }
    };
    page.on("response", observeResponse);
    try {
      await input.waitFor({ state: "attached", timeout: 30_000 });
      if (sessionRenewed || fileRetried) {
        if (await receipt.isVisible() && !await fieldError.isVisible()) return;
        await input.setInputFiles([]);
      }
      await input.setInputFiles(file, { timeout: 60_000 });
      const deadline = Date.now() + 60_000;
      // A rejected signature often produces no validation message or preview.
      // Ignore a previous attempt's lingering field error while waiting for its replacement.
      let staleError = (sessionRenewed || fileRetried) && await fieldError.isVisible();
      while (Date.now() < deadline && !signatureExpired && !requestFailure) {
        const invalid = await fieldError.isVisible();
        if (!invalid && await receipt.isVisible()) {
          log(options, "[taobao-drama] 成本材料上传完成，表单已回填预览");
          return;
        }
        if (!invalid) staleError = false;
        if (invalid && !staleError) break;
        await page.waitForTimeout(200);
      }
      const reason = await fieldError.isVisible() ? await fieldError.innerText() : requestFailure || "淘宝未回填成本材料预览";
      const detail = [...stages].map(([stage, status]) => `${stage} ${status}`).join("；") || "未观察到上传接口返回";
      if (signatureExpired) {
        if (sessionRenewed) throw new Error(`TAOBAO_DRAMA_COST_MATERIAL_SESSION_EXPIRED: 重新登录后淘宝仍拒绝成本材料签名；${detail}`);
        sessionRenewed = true;
        try {
          await renewCostUploadSession(page, options);
        } catch (cause) {
          throw new Error(`TAOBAO_DRAMA_COST_MATERIAL_SESSION_EXPIRED: 淘宝登录未完成；${detail}`, { cause });
        }
        continue;
      }
      if (fileRetried) throw new Error(`TAOBAO_DRAMA_COST_MATERIAL_UPLOAD_NOT_ACCEPTED: ${reason}；${detail}`);
      fileRetried = true;
      log(options, `[taobao-drama] ${reason}；${detail}。重新选择同一份成本材料`);
    } finally {
      page.off("response", observeResponse);
    }
  }
}

async function validationMessages(page: Page) {
  const messages = (await page.locator(validationSelector).allInnerTexts().catch(() => []))
    .map((text) => text.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (await page.locator("[aria-invalid='true']:visible").count().catch(() => 0)) {
    messages.push("存在未通过校验的字段");
  }
  return [...new Set(messages)];
}

export function isTaobaoCollectionCreateSuccessSignal(state: {
  navigated: boolean;
  successMessageVisible: boolean;
  createButtonVisible: boolean;
  settlePeriodComplete: boolean;
}) {
  return state.navigated || state.successMessageVisible ||
    (state.settlePeriodComplete && !state.createButtonVisible);
}

export function shouldRetryTaobaoCollectionCreate(state: {
  success: boolean;
  alreadyRetried: boolean;
  settlePeriodComplete: boolean;
  createButtonVisible: boolean;
  createButtonEnabled: boolean;
}) {
  return !state.success && !state.alreadyRetried && state.settlePeriodComplete &&
    state.createButtonVisible && state.createButtonEnabled;
}

async function createSucceeded(page: Page, createButton: Locator, clickedAt: number) {
  return isTaobaoCollectionCreateSuccessSignal({
    navigated: isTaobaoCreatorSuccessNavigation(page.url(), "collection"),
    successMessageVisible: await page.getByText(/创建成功|合集创建成功|已创建/)
      .filter({ visible: true }).first().isVisible().catch(() => false),
    createButtonVisible: await createButton.isVisible().catch(() => false),
    settlePeriodComplete: Date.now() - clickedAt >= TAOBAO_DRAMA_MIN_SETTLE_MS,
  });
}

export async function fillAndCreateTaobaoCollection(
  page: Page,
  task: TaobaoCollectionMetadata,
  coverFile: string,
  costConfigImage: string,
  options: TaobaoDramaRuntimeOptions,
) {
  log(options, "[taobao-drama] 开始填写合集必填信息", {
    title: task.title,
    shortDramaType: task.shortDramaType,
    shortDramaTags: task.shortDramaTags,
    audience: task.audience,
  });
  const runStep = async <T>(
    label: string,
    action: () => Promise<T>,
    retryAfterSuccessfulVerification = true,
  ) => {
    log(options, `[taobao-drama] 合集表单：开始${label}`);
    const startedAt = Date.now();
    const heartbeat = setInterval(() => log(options,
      `[taobao-drama] 合集表单：${label}仍在等待，已等待${Math.floor((Date.now() - startedAt) / 1_000)}秒`), 15_000);
    try {
      const result = await runWithTaobaoVerificationRetry(page, options, action, label, retryAfterSuccessfulVerification);
      log(options, `[taobao-drama] 合集表单：完成${label}`);
      return result;
    } catch (error) {
      errorLog(options, `[taobao-drama] 合集表单：${label}失败`, { error });
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  };
  const fillThroughCover = async () => {
    await runStep("填写合集标题", () =>
      fillTextField(page, ["合集标题", "合集名称", "短剧名称", "标题"], task.title));
    await runStep("选择合集类型", () =>
      selectFieldValue(page, ["合集类型"], TAOBAO_DRAMA_FIXED_FIELDS.collectionType));
    await runStep("选择短剧类型", () => selectFieldValue(page, ["短剧类型"], task.shortDramaType));
    await runStep("选择付费方式", () =>
      selectFieldValue(page, ["付费方式"], TAOBAO_DRAMA_FIXED_FIELDS.paymentMode));
    await runStep("选择短剧标签", () => selectTaobaoDramaCollectionTags(page, task.shortDramaTags));
    await runStep("选择完结状态", () =>
      selectFieldValue(page, ["是否完结", "完结状态"], TAOBAO_DRAMA_FIXED_FIELDS.completionStatus));
    await runStep("选择观看受众", () => selectFieldValue(page, ["观看受众", "受众"], task.audience));
    await runStep("上传合集封面", () => uploadTaobaoCollectionCover(page, coverFile, options));
  };
  try {
    await fillThroughCover();
  } catch (error) {
    if (!(error instanceof Error) || (!(error instanceof TaobaoCoverImageInfoError)
      && error.message !== "TAOBAO_DRAMA_COVER_CROP_DIALOG_NOT_FOUND")) throw error;
    log(options, `[taobao-drama] ${error.message}，刷新创建页后重新填写并上传同一封面一次`);
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
    await waitForTaobaoPage(page, "collection", options);
    await fillThroughCover();
  }
  await runStep("选择备案类型", () =>
    selectFieldValue(page, ["备案类型"], TAOBAO_DRAMA_FIXED_FIELDS.filingType));
  await runStep("选择制作成本", () =>
    selectFieldValue(page, ["制作成本"], TAOBAO_DRAMA_FIXED_FIELDS.productionCost));
  await runStep("填写制作机构", () =>
    fillTextField(page, ["制作机构"], TAOBAO_DRAMA_FIXED_FIELDS.productionCompany));
  await runStep("填写制片人", () =>
    fillTextField(page, ["制片人"], TAOBAO_DRAMA_FIXED_FIELDS.producerName));
  await runStep("填写导演", () =>
    fillTextField(page, ["导演"], TAOBAO_DRAMA_FIXED_FIELDS.directorName));
  await runStep("填写编剧", () =>
    fillTextField(page, ["编剧"], TAOBAO_DRAMA_FIXED_FIELDS.scriptwriterName));
  await runStep("填写主要演员", () =>
    fillTextField(page, ["主要演员"], task.mainActors?.trim() || TAOBAO_DRAMA_FIXED_FIELDS.mainActors));
  await runStep("填写集数", () => fillTextField(page, ["集数"], String(task.episodeCount)));
  await runStep("填写集均时长", () =>
    fillTextField(
      page,
      ["集均时长(分钟)", "集均时长（分钟）", "集均时长"],
      String(TAOBAO_DRAMA_FIXED_FIELDS.averageEpisodeDurationMinutes),
    ));
  if (task.summary.trim().length < 100) {
    throw new Error(`TAOBAO_DRAMA_COLLECTION_SUMMARY_TOO_SHORT: length=${task.summary.trim().length} min=100`);
  }
  await runStep("填写内容概要", () =>
    fillTextField(page, ["内容概要"], task.summary.trim().slice(0, 3_000)));
  await runStep("上传成本配置材料", () => uploadTaobaoCostConfigMaterial(page, costConfigImage, options));

  await runStep("填写新热剧保底计划", () => fillTaobaoGuaranteePlan(page, task));

  const createButton = page.getByRole("button", { name: /^\s*(?:确认创建|创建合集|创建)\s*$/ })
    .filter({ visible: true }).last();
  await createButton.waitFor({ state: "visible", timeout: 30_000 });
  const confirmDialog = page
    .locator(".next-dialog:visible, .ant-modal:visible, .semi-modal:visible, [role='dialog']:visible")
    .filter({ hasText: /创建/ }).last();
  const clickCreate = async () => {
    await options.onSubmitCheckpoint?.({ kind: "collection", state: "submitting" });
    await createButton.click({ timeout: 30_000 });
    let submittedAt = Date.now();
    if (await confirmDialog.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await confirmDialog.getByRole("button", { name: /^\s*(?:确认创建|确定|确认)\s*$/ })
        .filter({ visible: true }).last().click({ timeout: 30_000 });
      submittedAt = Date.now();
    }
    return submittedAt;
  };
  let clickedAt = await runStep("创建合集", clickCreate, false);
  log(options, "[taobao-drama] 已点击创建合集，进入至少10秒结算期");
  let success = false;
  let retriedCreate = false;
  let deadline = clickedAt + 60_000;
  while (Date.now() < deadline) {
    deadline += await waitForTaobaoHumanVerification(page, options);
    const validation = await validationMessages(page);
    if (validation.length) {
      await options.onSubmitCheckpoint?.({ kind: "collection", state: "rejected" });
      await page.waitForTimeout(Math.max(0, TAOBAO_DRAMA_MIN_SETTLE_MS - (Date.now() - clickedAt)));
      throw new Error(`TAOBAO_DRAMA_COLLECTION_FORM_INVALID: ${validation.join("；")}`);
    }
    success ||= await createSucceeded(page, createButton, clickedAt);
    if (success && Date.now() - clickedAt >= TAOBAO_DRAMA_MIN_SETTLE_MS) break;
    const settlePeriodComplete = Date.now() - clickedAt >= TAOBAO_DRAMA_MIN_SETTLE_MS;
    if (shouldRetryTaobaoCollectionCreate({
      success,
      alreadyRetried: retriedCreate,
      settlePeriodComplete,
      createButtonVisible: await createButton.isVisible().catch(() => false),
      createButtonEnabled: await createButton.isEnabled().catch(() => false),
    })) {
      retriedCreate = true;
      clickedAt = await runStep("再次确认创建合集", clickCreate, false);
      deadline = clickedAt + 60_000;
      log(options, "[taobao-drama] 创建按钮仍可用，已补点一次并重新进入结算期");
      continue;
    }
    await page.waitForTimeout(250);
  }
  if (!success) throw new Error("TAOBAO_DRAMA_COLLECTION_CREATE_RESULT_NOT_RECOGNIZED");
  const remaining = TAOBAO_DRAMA_MIN_SETTLE_MS - (Date.now() - clickedAt);
  if (remaining > 0) await page.waitForTimeout(remaining);
  await options.onSubmitCheckpoint?.({ kind: "collection", state: "confirmed" });
  log(options, "[taobao-drama] 合集创建成功且10秒结算期完成");
}
