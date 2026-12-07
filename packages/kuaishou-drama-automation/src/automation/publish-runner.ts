import type { BrowserContext, Page } from "playwright";
import { captureAutomationFailureDiagnostics } from "@dramabridge/automation-logging";
import { KUAISHOU_DRAMA_EDIT_URL } from "../shared/constants.js";
import type { ClaimedKuaishouDramaTask, KuaishouDramaPublishVariant, KuaishouDramaRuntimeOptions, KuaishouDramaTaskConfig } from "../shared/types.js";
import { createKuaishouDramaPublishVariants } from "../shared/publish-variants.js";
import { log, saveCredentialState } from "./browser-session.js";
import { openExistingKuaishouDramaVideoStep, queryExistingKuaishouDrama, readMissingKuaishouEpisodes } from "./new-existing-drama.js";
import { fillNewKuaishouBasicInfo } from "./new-basic-info.js";
import { fillNewKuaishouEpisodes } from "./new-episodes.js";
import { fillAndSubmitNewKuaishouSaleInfo } from "./new-sale-info.js";
import { executeKuaishouDramaVariants } from "./variant-results.js";
import { KuaishouBrowserUnavailableError, KuaishouTaskPages } from "./task-pages.js";
import { installWarningMessageGuard, throwIfKuaishouWarningCaptured } from "./warning-guard.js";

export async function fillKuaishouDramaEditForm(page: Page, task: KuaishouDramaTaskConfig, variant: KuaishouDramaPublishVariant, resourceName: string, options: KuaishouDramaRuntimeOptions) {
  await fillNewKuaishouBasicInfo(page, task, variant, options);
  await fillNewKuaishouEpisodes(page, task, variant, resourceName, options);
  await fillAndSubmitNewKuaishouSaleInfo(page, task, variant, options);
}

async function openKuaishouDramaEditPage(context: BrowserContext, page: Page, options: KuaishouDramaRuntimeOptions, allowLogin: boolean) {
  await installWarningMessageGuard(page, options);
  await page.goto(KUAISHOU_DRAMA_EDIT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.locator("#miniSeriesTitle").waitFor({ state: "visible", timeout: allowLogin ? 10 * 60_000 : 60_000 });
  if (allowLogin) await saveCredentialState(context, options);
}

export async function prepareKuaishouDramaIdlePage(context: BrowserContext, page: Page, options: KuaishouDramaRuntimeOptions) {
  await openKuaishouDramaEditPage(context, page, options, true);
  log(options, "[kuaishou-drama] 新版快手页面就绪，等待任务");
}

async function resumeNewKuaishouDraft(page: Page, task: KuaishouDramaTaskConfig, variant: KuaishouDramaPublishVariant, resourceName: string, options: KuaishouDramaRuntimeOptions, complete: boolean) {
  if (!complete) await fillNewKuaishouEpisodes(page, task, variant, resourceName, options);
  else {
    const agreement = page.locator("label.ant-checkbox-wrapper").filter({ hasText: "付费短剧经营者服务协议" });
    await agreement.locator('input[type="checkbox"]').check();
    await page.getByRole("button", { name: "下一步", exact: true }).click();
    await page.waitForURL(/\/create\/sale-info/, { timeout: 60_000 });
  }
  await fillAndSubmitNewKuaishouSaleInfo(page, task, variant, options);
}

export async function runPublishTask(
  context: BrowserContext,
  page: Page,
  options: KuaishouDramaRuntimeOptions,
  resolvedTask: {
    taskConfig: KuaishouDramaTaskConfig;
    resourceName: string;
    claimedTask?: ClaimedKuaishouDramaTask;
  },
  prepareTask?: (needsFormMaterials: boolean) => Promise<void>,
) {
  log(options, "[kuaishou-drama] opening edit page in dedicated task tab");
  const pages = new KuaishouTaskPages(context, page,
    target => openKuaishouDramaEditPage(context, target, options, true),
    message => log(options, `[kuaishou-drama] ${message}`));
  try {
    await pages.read(target => openKuaishouDramaEditPage(context, target, options, true));
    const { taskConfig, resourceName } = resolvedTask;

    const variants = createKuaishouDramaPublishVariants(taskConfig);
    log(
      options,
      `[kuaishou-drama] publish variants selected: ${variants.map((item) => item.kind).join(",")}`,
    );
    const existingDramas = new Map<
      KuaishouDramaPublishVariant["kind"],
      Awaited<ReturnType<typeof queryExistingKuaishouDrama>>
    >();
    const completeDrafts = new Set<KuaishouDramaPublishVariant["kind"]>();
    const checkEpisodes = async (target: Page, existing: NonNullable<Awaited<ReturnType<typeof queryExistingKuaishouDrama>>>, variant: KuaishouDramaPublishVariant) => {
      const missing = await readMissingKuaishouEpisodes(target, existing.miniSeriesId, taskConfig.episodeCount);
      log(options, `[kuaishou-drama] verified episodes: title=${variant.title} miniSeriesId=${existing.miniSeriesId} ready=${taskConfig.episodeCount - missing.length}/${taskConfig.episodeCount}`);
      return missing;
    };
    const queryFailures = new Map<KuaishouDramaPublishVariant["kind"], unknown>();
    for (const variant of variants) {
      try {
        const existing = await pages.read(target => queryExistingKuaishouDrama(target, variant, options));
        existingDramas.set(variant.kind, existing);
        if (existing && existing.state !== "rejected") {
          const missing = await pages.read(target => checkEpisodes(target, existing, variant));
          if (missing.length && existing.state === "submitted") throw new Error(`快手已提交版本缺少上传成功的剧集：第 ${missing.join("、")} 集`);
          if (!missing.length && existing.state === "draft") completeDrafts.add(variant.kind);
        }
      } catch (error) {
        if (error instanceof KuaishouBrowserUnavailableError) throw error;
        queryFailures.set(variant.kind, error);
      }
    }
    const needsUpload = variants.filter((variant) => !completeDrafts.has(variant.kind) && !queryFailures.has(variant.kind)
      && (!existingDramas.get(variant.kind) || existingDramas.get(variant.kind)?.state === "draft"));
    let preparationFailure: Error | undefined;
    if (needsUpload.length) {
      try {
        // New-site draft continuation also batches episode covers. Existing base
        // information does not mean that local episode artwork is already ready.
        await prepareTask?.(true);
      } catch (error) {
        preparationFailure = new Error("快手上传素材准备失败", { cause: error });
      }
    }

    const runVariant = async (
      targetPage: Page,
      variant: KuaishouDramaPublishVariant,
    ) => {
      log(options, `[kuaishou-drama] tab started: ${variant.kind}`);
      try {
        await targetPage.bringToFront();
        const existing = existingDramas.get(variant.kind);
        if (existing) {
          await openExistingKuaishouDramaVideoStep(targetPage, existing.miniSeriesId, options);
          await resumeNewKuaishouDraft(targetPage, taskConfig, variant, resourceName, options, completeDrafts.has(variant.kind));
        } else {
          await fillKuaishouDramaEditForm(targetPage, taskConfig, variant, resourceName, options);
        }
        await throwIfKuaishouWarningCaptured(targetPage, options);
        log(options, `[kuaishou-drama] tab completed: ${variant.kind}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/^KUAISHOU_DRAMA_WARNING_MESSAGE:\s*已有相同的短剧标题[。！!]?$/u.test(message)) {
          // Re-query after the warning: a concurrent upload may have created this version
          // after our preflight. The all-modes list still requires the same title and monetization mode.
          const existing = await pages.read(target => queryExistingKuaishouDrama(target, variant, options, true));
          if (!existing) throw new Error(`快手提示重名，但当前账号查不到同名同售卖方式的版本：${variant.title}`);
          if (existing.state === "rejected") throw new Error(`快手版本审核未通过：${existing.rejectionReason}`);
          const missing = await pages.read(target => checkEpisodes(target, existing, variant));
          if (missing.length) throw new Error(`快手同名版本缺少上传成功的剧集：第 ${missing.join("、")} 集`);
          if (existing.state === "draft") {
            const draftPage = await pages.newUploadPage();
            try {
              await openExistingKuaishouDramaVideoStep(draftPage, existing.miniSeriesId, options);
              await resumeNewKuaishouDraft(draftPage, taskConfig, variant, resourceName, options, true);
            } finally {
              await draftPage.close().catch(() => undefined);
            }
          } else {
            options.onSubmitCheckpoint?.({ variant: variant.kind, state: "confirmed" });
          }
          return;
        }
        log(options, `[kuaishou-drama] tab failed: ${variant.kind}: ${message}`);
        // Capture the failing version before its dedicated tab is closed.
        await captureAutomationFailureDiagnostics({
          platform: "kuaishou-drama", error, page: targetPage,
          logFilePath: options.logFilePath,
          task: {
            accountTaskId: resolvedTask.claimedTask?.accountTaskId,
            title: variant.title,
          },
        }).catch(() => undefined);
        throw pages.failure(error);
      }
    };

    pages.assertConnected();
    return await executeKuaishouDramaVariants(variants, async (variant, index) => {
      if (preparationFailure && !completeDrafts.has(variant.kind)) throw preparationFailure;
      log(options, `[kuaishou-drama] opening next publish variant: ${variant.kind}`);
      const variantPage = index === 0 ? await pages.readyQueryPage() : await pages.newUploadPage();
      try {
        if (index > 0) await openKuaishouDramaEditPage(context, variantPage, options, false);
        await runVariant(variantPage, variant);
      } catch (error) {
        throw pages.failure(error);
      } finally {
        if (variantPage !== page) await variantPage.close().catch(() => undefined);
      }
    }, async (variant) => {
      if (queryFailures.has(variant.kind)) throw queryFailures.get(variant.kind);
      const existing = existingDramas.get(variant.kind);
      if (existing?.state === "rejected") {
        throw new Error(`快手${variant.title}审核未通过，请处理后重试：${existing.rejectionReason}`);
      }
      if (existing?.state !== "submitted") return false;
      options.onSubmitCheckpoint?.({ variant: variant.kind, state: "confirmed" });
      log(options, `[kuaishou-drama] version already submitted; skipping upload: ${variant.kind} `
        + `title=${variant.title} miniSeriesId=${existing.miniSeriesId} auditStatus=${existing.auditStatus}`);
      return true;
    });
  } finally {
    await pages.dispose();
  }
}
