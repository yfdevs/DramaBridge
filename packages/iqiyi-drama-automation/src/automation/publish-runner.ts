import { setTimeout as delay } from "node:timers/promises";

import type { BrowserContext, Page, Response } from "playwright";

import { iqiyiCreateUrl } from "../shared/constants.js";
import { log } from "../shared/logger.js";
import type { PreparedIqiyiMaterials } from "../shared/materials.js";
import { resolveIqiyiRecommendation } from "../shared/recommendation.js";
import type {
  ClaimedIqiyiDramaTask,
  IqiyiDramaRuntimeOptions,
  IqiyiDramaType,
} from "../shared/types.js";
import {
  iqiyiDramaLoginStateFromUrl,
  saveCredentialState,
  waitForIqiyiLogin,
} from "./browser-session.js";
import {
  clickIqiyiButton,
  fillIqiyiField,
  iqiyiButtonDiagnostic,
  openIqiyiSection,
  selectFirstIqiyiOption,
  throwIfIqiyiFormInvalid,
  uploadIqiyiFiles,
} from "./form-controls.js";
import { uploadIqiyiEpisodeVideos } from "./video-upload.js";

const createControlSelector = "form input:not([type='hidden']),form textarea,[class*='form'] input";
const postSubmitSettleMs = 10_000;

async function waitForCreateForm(page: Page) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const controls = await page.locator(createControlSelector)
      .filter({ visible: true }).count();
    if (controls > 0) return;
    await page.waitForTimeout(500);
  }
  throw new Error(`IQIYI_DRAMA_CREATE_FORM_NOT_READY: ${new URL(page.url()).pathname}`);
}

function scheduledOnlineTimeAfterOneDay(now = new Date()) {
  const scheduled = new Date(now);
  scheduled.setDate(scheduled.getDate() + 1);
  const pad = (value: number) => String(value).padStart(2, "0");
  return [
    `${scheduled.getFullYear()}-${pad(scheduled.getMonth() + 1)}-${pad(scheduled.getDate())}`,
    `${pad(scheduled.getHours())}:${pad(scheduled.getMinutes())}:${pad(scheduled.getSeconds())}`,
  ].join(" ");
}

function releaseDateFor(now = new Date()) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}

export async function fillIqiyiPaymentFields(
  page: Page,
  options: IqiyiDramaRuntimeOptions,
  payload: ClaimedIqiyiDramaTask["playlet"],
) {
  const isShortDrama = payload.dramaType === "short-drama";
  await fillIqiyiField(page, options, {
    aliases: ["付费状态", "是否付费"],
    value: isShortDrama ? payload.paymentStatus : "免费",
    kind: "radio",
    required: true,
  });
  if (!isShortDrama || payload.paymentStatus !== "付费") return;

  await fillIqiyiField(page, options, {
    aliases: ["是否可转免"],
    value: payload.convertibleToFree,
    kind: "choice",
    required: true,
  });
  await fillIqiyiField(page, options, {
    aliases: ["开始付费集"],
    value: payload.paidStartEpisode,
    required: true,
  });
}

async function confirmIqiyiNoCompanySelection(page: Page) {
  const dialog = page.locator("[role='dialog'],.mp-modal,.mp-dialog,.ant-modal,.el-dialog")
    .filter({ hasText: /无制作方|无联合出品方|不可更改|确认/u, visible: true })
    .last();
  if (!(await dialog.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false))) {
    return;
  }
  const confirm = dialog.getByRole("button", { name: /^(确定|确认)$/u })
    .filter({ visible: true })
    .last();
  await confirm.waitFor({ state: "visible", timeout: 5_000 });
  await confirm.click({ force: true, timeout: 5_000 });
}

export async function fillIqiyiNoCompanyFields(
  page: Page,
  options: IqiyiDramaRuntimeOptions,
  dramaType: IqiyiDramaType,
) {
  await fillIqiyiField(page, options, {
    aliases: ["制作方"],
    value: "无制作方",
    kind: "choice",
    required: true,
  });
  await confirmIqiyiNoCompanySelection(page);

  if (dramaType !== "short-drama") return;

  await fillIqiyiField(page, options, {
    aliases: ["联合出品方"],
    value: "无联合出品方",
    kind: "choice",
    required: true,
  });
  await confirmIqiyiNoCompanySelection(page);
}

export async function navigateToIqiyiCreateForm(page: Page, targetUrl: string, options: IqiyiDramaRuntimeOptions) {
  // Only navigation to an empty creation page can be retried. Never replay a submit.
  const navigate = () => page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  try {
    await navigate();
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "TimeoutError" || page.isClosed()) throw error;
    if (iqiyiDramaLoginStateFromUrl(page.url()) === "login-required") return;
    if (page.url().split(/[?#]/u)[0] === targetUrl &&
        await page.locator(createControlSelector).filter({ visible: true }).count() > 0) return;
    log(options, "[iqiyi-drama] create page timed out before filling, retrying navigation once");
    await navigate();
  }
}

export async function openIqiyiCreatePage(
  page: Page,
  context: BrowserContext,
  task: ClaimedIqiyiDramaTask,
  options: IqiyiDramaRuntimeOptions,
) {
  const targetUrl = iqiyiCreateUrl(task.playlet.dramaType);
  const navigate = () => navigateToIqiyiCreateForm(page, targetUrl, options);
  await navigate();
  await page.waitForTimeout(1_000);
  if (iqiyiDramaLoginStateFromUrl(page.url()) !== "logged-in") {
    await waitForIqiyiLogin(page, context, options);
    await navigate();
  }
  if (iqiyiDramaLoginStateFromUrl(page.url()) !== "logged-in") {
    throw new Error(`IQIYI_DRAMA_LOGIN_REQUIRED: url=${page.url()}`);
  }
  await waitForCreateForm(page);
  await saveCredentialState(context, options).catch(() => undefined);
}

async function validateIqiyiBasicFields(page: Page, releaseDate: string) {
  try {
    await throwIfIqiyiFormInvalid(page);
  } catch (error) {
    // Changing onlineTime validates publishDate while it is still empty. The old
    // message can remain visible during the date picker's exit transition.
    if (!(error instanceof Error) || error.message !== "IQIYI_DRAMA_FORM_INVALID: 发行日期：不可为空") {
      throw error;
    }
    const field = page.locator(".mp-form-item:visible:has(label[for=publishDate])");
    const input = field.locator("input:visible").first();
    if (!await input.count() || await input.inputValue() !== releaseDate) throw error;
    const stale = field.locator(".mp-form-item__error").filter({ hasText: /^\s*不可为空\s*$/u });
    await stale.first().waitFor({ state: "hidden", timeout: 2_000 }).catch(() => { throw error; });
    await throwIfIqiyiFormInvalid(page);
  }
  // These current-account fields can be prefilled by the platform. Never log their values.
  const empty = await page.locator(".mp-form-item.is-required:visible").evaluateAll((fields) => {
    const required = ["contactUser", "contactPhone", "contactEmail", "cost", "onlineTime", "publishDate", "nadouProApplyId"];
    return fields.flatMap((field) => {
      const label = field.querySelector<HTMLLabelElement>(".mp-form-item__label");
      if (!label || !required.includes(label.htmlFor)) return [];
      const input = field.querySelector<HTMLInputElement>("input:not([type=hidden])");
      if (!input || input.value.trim()) return [];
      return [label.textContent?.replace(/^[\s*＊]+|[\s*＊:：]+$/gu, "") || label.htmlFor];
    });
  });
  if (empty.length) {
    throw new Error(`IQIYI_DRAMA_FORM_INVALID: ${empty.map((name) => name + "：不可为空").join("；")}`);
  }
}

export async function fillIqiyiBasicFields(
  page: Page,
  options: IqiyiDramaRuntimeOptions,
  payload: ClaimedIqiyiDramaTask["playlet"],
  taskRunTime: Date,
) {
  if (payload.dramaType === "short-drama") {
    await fillIqiyiField(page, options, {
      aliases: ["成片状态"],
      value: "成片",
      kind: "radio",
      required: true,
    });
    await fillIqiyiField(page, options, {
      aliases: ["上线类型"],
      value: "全集",
      kind: "radio",
      required: true,
    });
    await fillIqiyiField(page, options, {
      aliases: ["制作声明"],
      value: "含AI生成内容",
      kind: "radio",
      required: true,
    });
  }

  // Both project types require an explicit choice. Keep an existing approved-IP selection.
  const selectedIp = page.locator(
    ".clazz-isNadouProIp,.mp-form-item:has(label[for=isNadouProIp])",
  ).filter({ visible: true }).locator("input[type=radio]:checked,[role=radio][aria-checked=true]");
  if (await selectedIp.count() === 0) {
    await fillIqiyiField(page, options, {
      aliases: ["是否纳逗Pro专区IP", "是否纳逗 Pro 专区 IP"],
      value: "否",
      kind: "radio",
      required: true,
    });
  }

  const filledProductionCostYuan = await fillIqiyiField(page, options, {
    aliases: ["制作成本", "制作成本（元）", "制作成本(元)", "项目制作成本", "项目制作成本（元）"],
    placeholders: ["请填写9位以内的数字（单位：元）"],
    value: payload.productionCostYuan,
  });
  if (!filledProductionCostYuan) {
    await fillIqiyiField(page, options, {
      aliases: ["制作成本（万元）", "制作成本(万元)", "项目制作成本（万元）", "项目制作成本(万元)"],
      value: payload.productionCostYuan / 10_000,
      required: true,
    });
  }
  await fillIqiyiField(page, options, {
    aliases: ["定时上线"],
    value: scheduledOnlineTimeAfterOneDay(taskRunTime),
    kind: "date",
    required: true,
  });
  const releaseDate = releaseDateFor(taskRunTime);
  await fillIqiyiField(page, options, {
    aliases: ["发行日期"],
    value: releaseDate,
    kind: "date",
    required: true,
  });
  await validateIqiyiBasicFields(page, releaseDate);
}

export async function fillIqiyiContentText(
  page: Page,
  options: IqiyiDramaRuntimeOptions,
  payload: ClaimedIqiyiDramaTask["playlet"],
  recommendation: string,
) {
  await fillIqiyiField(page, options, {
    aliases: ["标题", "剧名", "项目名称", "作品名称", "专辑名称"],
    value: payload.title,
    required: true,
  });
  await fillIqiyiField(page, options, {
    aliases: ["一句话推荐"],
    value: recommendation,
    required: true,
  });
  await throwIfIqiyiFormInvalid(page);
  await fillIqiyiField(page, options, {
    aliases: ["简介", "剧情简介", "作品简介", "项目简介", "故事梗概"],
    // The creator synopsis validator rejects ideographic zero (U+3007).
    value: payload.summary.replace(/〇/gu, "零"),
    kind: "textarea",
    required: true,
  });
}

async function runIqiyiPublishAttempt(
  page: Page,
  context: BrowserContext,
  task: ClaimedIqiyiDramaTask,
  options: IqiyiDramaRuntimeOptions,
  materials: PreparedIqiyiMaterials,
  recommendation: string,
  taskRunTime: Date,
) {
  const payload = task.playlet;
  const isShortDrama = payload.dramaType === "short-drama";
  await fillIqiyiBasicFields(page, options, payload, taskRunTime);
  await openIqiyiSection(page, "资质文件");
  await fillIqiyiField(page, options, {
    aliases: ["出品方"],
    value: payload.productionOrganization,
    required: true,
  });
  await uploadIqiyiFiles(page, options, {
    aliases: ["知识产权声明文件"],
    files: payload.copyright.productionProofFiles,
    required: true,
  });
  await uploadIqiyiFiles(page, options, {
    aliases: ["版权证明文件"],
    files: materials.copyrightProofFiles,
    required: true,
  });
  await fillIqiyiNoCompanyFields(page, options, payload.dramaType);
  await throwIfIqiyiFormInvalid(page);
  await openIqiyiSection(page, "作品内容");
  await fillIqiyiContentText(page, options, payload, recommendation);
  await fillIqiyiField(page, options, {
    aliases: ["总集数", "集数", "计划集数"],
    value: payload.episodeCount,
    required: true,
  });
  if (!isShortDrama) {
    await fillIqiyiField(page, options, {
      aliases: ["上线类型"],
      value: "全集",
      kind: "radio",
      required: true,
    });
  }
  await fillIqiyiPaymentFields(page, options, payload);
  await fillIqiyiField(page, options, {
    aliases: isShortDrama ? ["分类"] : ["受众类型", "目标受众", "受众"],
    value: payload.audienceType,
    kind: "choice",
    required: true,
  });
  if (!isShortDrama) {
    await fillIqiyiField(page, options, {
      aliases: ["画面"],
      value: payload.visualType,
      kind: "choice",
      required: true,
    });
    await fillIqiyiField(page, options, {
      aliases: ["内容来源"],
      value: payload.contentSource,
      kind: "choice",
      required: true,
    });
    if (payload.secondaryCategories.length === 0) {
      throw new Error("IQIYI_DRAMA_REQUIRED_FIELD_VALUE_MISSING: 大标签");
    }
    for (const category of payload.secondaryCategories) {
      await fillIqiyiField(page, options, {
        aliases: ["大标签", "内容标签", "标签", "二级分类"],
        value: category,
        kind: "choice",
        required: true,
      });
    }
  } else {
    const tags = [...new Set(payload.secondaryCategories)];
    if (tags.length === 0) {
      throw new Error("IQIYI_DRAMA_REQUIRED_FIELD_VALUE_MISSING: 标签");
    }
    for (const tag of tags) {
      await fillIqiyiField(page, options, {
        aliases: ["标签"],
        value: tag,
        kind: "choice",
        required: true,
      });
    }
  }
  await throwIfIqiyiFormInvalid(page);
  await uploadIqiyiFiles(page, options, {
    aliases: ["封面编辑", "封面"],
    files: [payload.horizontalCoverFile!, payload.verticalCoverFile!],
    required: true,
    settleCoverEditor: true,
  });

  await openIqiyiSection(page, "上传正片");
  await uploadIqiyiEpisodeVideos(page, task, options);

  await openIqiyiSection(page, "签约意向");
  await selectFirstIqiyiOption(page, options, {
    aliases: ["签约意向"],
    placeholders: ["请选择签约意向"],
    required: true,
  });

  await submitIqiyiProject(page, options, payload.dramaType);
  await saveCredentialState(context, options).catch(() => undefined);
}

export async function submitIqiyiProject(
  page: Page,
  options: IqiyiDramaRuntimeOptions,
  dramaType: IqiyiDramaType,
) {
  await throwIfIqiyiFormInvalid(page);
  const comic = dramaType === "comic-drama";
  const submitPath = `/mp/${comic ? "comic" : "mini"}-play/api/1.0/project/submit`;
  const successPath = comic ? "/manage/comicPlay/album" : "/manage/miniPlay/project";
  let result: { code: number; message: string } | undefined;
  const onResponse = async (response: Response) => {
    const url = new URL(response.url());
    if (response.request().method() !== "POST" || url.pathname !== submitPath ||
        !["https://mp-api.iqiyi.com", "https://creator.iqiyi.com"].includes(url.origin)) return;
    const body = await response.json().catch(() => null);
    if (typeof body?.code === "number" && (body.code !== 0 || response.ok())) {
      result = { code: body.code, message: typeof body.msg === "string" ? body.msg.slice(0, 300) : "" };
    }
  };

  // The creator saves drafts separately. Only its final submit response or corresponding
  // project-list redirect confirms acceptance, even when the form shows no error.
  let attempted = false;
  let clickError: unknown;
  try {
    const names = ["提交项目"];
    const clicked = await clickIqiyiButton(page, names, {
      timeoutMs: 60_000,
      beforeClick() {
        attempted = true;
        page.on("response", onResponse);
      },
    }).catch((error) => {
      if (!attempted) throw error;
      // The click may have reached the page even if the browser lost its acknowledgement.
      clickError = error;
      return null;
    });
    if (!clicked && !attempted) {
      throw new Error(`IQIYI_DRAMA_SUBMIT_BUTTON_NOT_FOUND: ${await iqiyiButtonDiagnostic(page, names)}`);
    }
    log(options, "[iqiyi-drama] attempted submit once, waiting for project acceptance");
    const deadline = Date.now() + 30_000;
    await delay(postSubmitSettleMs);
    do {
      if (result?.code === 0) return;
      if (result) {
        throw new Error(`IQIYI_DRAMA_SUBMIT_FAILED: ${result.message || "平台拒绝提交"}（${result.code}）`);
      }
      if (page.isClosed()) break;
      const url = new URL(page.url());
      if (url.origin === "https://creator.iqiyi.com" && url.pathname === successPath) return;
      await throwIfIqiyiFormInvalid(page);
      await delay(300);
    } while (Date.now() < deadline);
    throw new Error("IQIYI_DRAMA_SUBMIT_RESULT_UNCONFIRMED: 未收到提交成功回执，请先到项目管理核对，避免重复提交", {
      cause: clickError,
    });
  } finally {
    page.off("response", onResponse);
  }
}

function isIqiyiFieldNotFoundError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith("IQIYI_DRAMA_FIELD_NOT_FOUND:");
}

export async function runIqiyiPublishTask(
  page: Page,
  context: BrowserContext,
  task: ClaimedIqiyiDramaTask,
  options: IqiyiDramaRuntimeOptions,
  materials: PreparedIqiyiMaterials,
) {
  const payload = task.playlet;
  const recommendation = await resolveIqiyiRecommendation(payload, options);
  const taskRunTime = new Date();
  await openIqiyiCreatePage(page, context, task, options);

  const fillFromStart = () => {
    log(
      options,
      `[iqiyi-drama] filling ${payload.dramaType} project: accountTaskId=${task.accountTaskId}`,
    );
    return runIqiyiPublishAttempt(
      page,
      context,
      task,
      options,
      materials,
      recommendation,
      taskRunTime,
    );
  };

  try {
    await fillFromStart();
  } catch (error) {
    if (!isIqiyiFieldNotFoundError(error)) throw error;
    log(options, "[iqiyi-drama] required field was not rendered; refreshing and refilling once", {
      accountTaskId: task.accountTaskId,
      error: error.message,
    });
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(1_000);
    if (iqiyiDramaLoginStateFromUrl(page.url()) !== "logged-in") {
      throw new Error(`IQIYI_DRAMA_LOGIN_REQUIRED: url=${page.url()}`, { cause: error });
    }
    await waitForCreateForm(page);
    await fillFromStart();
  }
}
