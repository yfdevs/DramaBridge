import type { Locator, Page } from "playwright";
import type { KuaishouDramaPublishVariant, KuaishouDramaRuntimeOptions, KuaishouDramaTaskConfig } from "../shared/types.js";
import { log } from "./browser-session.js";
import { readMissingKuaishouEpisodes } from "./new-existing-drama.js";

export function newKuaishouSaleExpectation(task: Pick<KuaishouDramaTaskConfig, "episodeCount">, variant: KuaishouDramaPublishVariant) {
  const paidRanges = variant.episodePriceRanges.filter(range => range.price === "付费");
  const first = paidRanges[0]?.startEpisode;
  if (!first) throw new Error("KUAISHOU_DRAMA_NEW_SALE_FREE_ONLY_UNSUPPORTED: 新版售卖必须指定起始解锁集，无法自动保持本任务全部免费的规则");
  if (!Number.isSafeInteger(first) || first < 1 || first > task.episodeCount
    || paidRanges.some((range, index) => range.endEpisode < range.startEpisode || range.endEpisode > task.episodeCount
      || (index > 0 && range.startEpisode !== paidRanges[index - 1]!.endEpisode + 1))
    || paidRanges[paidRanges.length - 1]!.endEpisode !== task.episodeCount) {
    throw new Error("KUAISHOU_DRAMA_NEW_SALE_RANGE_INVALID");
  }
  const isPaid = variant.kind === "full-paid";
  const priceYuan = isPaid ? variant.fullDramaPriceYuan : undefined;
  if (isPaid && (!Number.isFinite(priceYuan) || Number(priceYuan) <= 0)) throw new Error("KUAISHOU_DRAMA_NEW_SALE_PRICE_INVALID");
  return { revenueType: isPaid ? 1 : 2, startEpisode: first, priceYuan, priceFen: isPaid ? Math.round(Number(priceYuan) * 100) : undefined };
}

export function validateNewKuaishouSaleRequest(value: unknown, seriesId: number, task: Pick<KuaishouDramaTaskConfig, "episodeCount">, variant: KuaishouDramaPublishVariant) {
  const expected = newKuaishouSaleExpectation(task, variant);
  const body = value as { seriesId?: unknown; unlockStart?: unknown; submitType?: unknown; assetCreateScene?: unknown; assetPromotionType?: unknown; assetPromotionInfo?: Record<string, unknown>; transSaleTypeFlag?: unknown; seriesOnlineType?: unknown; saleInfo?: { revenueType?: unknown; seriesPrice?: unknown; iapSaleMode?: unknown; adUnlockCount?: unknown } } | null;
  if (body?.seriesId !== seriesId || body.submitType !== 1 || body.unlockStart !== expected.startEpisode
    || body.assetCreateScene !== 0 || body.assetPromotionType !== 2
    || (body.assetPromotionInfo != null && Object.keys(body.assetPromotionInfo).length !== 0)
    || body.transSaleTypeFlag !== false || body.seriesOnlineType !== 0
    || body.saleInfo?.revenueType !== expected.revenueType
    || (expected.revenueType === 1 && (body.saleInfo.iapSaleMode !== 1 || body.saleInfo.seriesPrice !== expected.priceFen))
    || (expected.revenueType === 2 && body.saleInfo.adUnlockCount !== 1)) {
    throw new Error("KUAISHOU_DRAMA_NEW_SALE_SUBMIT_PAYLOAD_MISMATCH: 平台提交的售卖规则与任务不一致，需人工核实，不会自动重复提交");
  }
}

async function fillAndVerify(input: Locator, value: number | string) {
  await input.fill(String(value));
  await input.blur();
  if (Number(await input.inputValue()) !== Number(value)) throw new Error("KUAISHOU_DRAMA_NEW_SALE_INPUT_NOT_PERSISTED");
}

async function fillSaleNumber(page: Page, label: string, value: number) {
  const field = page.locator('[class*="fieldItem___"]').filter({ has: page.getByText(label, { exact: true }) });
  await fillAndVerify(field.locator("input").first(), value);
}

export async function applyNewKuaishouSaleDefaults(page: Page) {
  for (const label of ["关闭", "分账", "暂不上架"]) {
    const option = page.getByText(label, { exact: true });
    await option.click();
    await option.and(page.locator('[class*="Active___"]')).waitFor({ state: "visible", timeout: 5_000 });
  }
}

/** New site sale form, followed by a single final submit and independent server-side verification. */
export async function fillAndSubmitNewKuaishouSaleInfo(page: Page, task: KuaishouDramaTaskConfig, variant: KuaishouDramaPublishVariant, options: KuaishouDramaRuntimeOptions) {
  const current = new URL(page.url());
  if (current.searchParams.has("assetId")) throw new Error("KUAISHOU_DRAMA_NEW_SALE_EXISTING_ASSET_EDIT_UNSUPPORTED: 不自动修改已有经营版本");
  const seriesId = Number(current.searchParams.get("seriesId"));
  if (!Number.isSafeInteger(seriesId) || seriesId <= 0) throw new Error("KUAISHOU_DRAMA_NEW_SALE_SERIES_ID_REQUIRED");
  const expected = newKuaishouSaleExpectation(task, variant);
  await page.getByPlaceholder("默认版本", { exact: true }).fill(variant.title);
  await page.getByText(expected.revenueType === 1 ? "付费解锁（IAP）" : "看广告解锁（IAA）", { exact: true }).click();
  if (expected.revenueType === 1) {
    await fillSaleNumber(page, "起始付费剧集", expected.startEpisode);
    await page.getByText("全剧解锁", { exact: true }).click();
    const price = page.getByText("全剧价格", { exact: true }).locator("..").locator("input");
    await fillAndVerify(price, expected.priceYuan!);
  } else {
    await fillSaleNumber(page, "观看1次广告解锁", 1);
    await fillSaleNumber(page, "起始看广剧集", expected.startEpisode);
  }
  await applyNewKuaishouSaleDefaults(page);
  const agreement = page.locator("label.ant-checkbox-wrapper").filter({ hasText: "付费短剧经营者服务协议" });
  await agreement.locator('input[type="checkbox"]').check();
  const submit = page.getByRole("button", { name: "提交审核", exact: true });
  await submit.waitFor({ state: "visible", timeout: 30_000 });
  await submit.scrollIntoViewIfNeeded();
  let clickedAt = Date.now();
  const endVerification = options.beginSubmitVerification?.();
  options.onSubmitCheckpoint?.({ variant: variant.kind, state: "submitting" });
  try {
    const responsePromise = page.waitForResponse(response => response.request().method() === "POST"
      && new URL(response.url()).pathname === "/rest/ad/native/series/content/asset/manage/create", { timeout: 60_000 });
    // Attach rejection immediately in case click fails before a request is made.
    void responsePromise.catch(() => undefined);
    await submit.click({ timeout: 30_000 });
    clickedAt = Date.now();
    const response = await responsePromise;
    validateNewKuaishouSaleRequest(response.request().postDataJSON(), seriesId, task, variant);
    const acknowledgement = await response.json();
    if (!response.ok() || acknowledgement?.successful !== true || acknowledgement?.result !== 1) {
      throw new Error(`KUAISHOU_DRAMA_NEW_SALE_SUBMIT_REJECTED: ${String(acknowledgement?.error_msg ?? response.status())}`);
    }
    const deadline = clickedAt + 90_000;
    let verified = false;
    while (Date.now() < deadline) {
      const state = await page.evaluate(async ({ seriesId, title }) => {
        const response = await fetch("/rest/ad/native/series/content/query/list", {
          method: "POST", credentials: "include", signal: AbortSignal.timeout(30_000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ seriesIdList: [seriesId], pageQueryParam: { pageIndex: 1, pageSize: 10 } }),
        });
        if (!response.ok) throw new Error(`HTTP_${response.status}`);
        const value = await response.json();
        if (value?.successful !== true || value.result !== 1 || !Array.isArray(value.data?.data)) throw new Error("SUBMIT_VERIFY_LIST_INVALID");
        const matches = value.data.data.filter((item: { seriesId?: unknown; seriesName?: unknown }) => item.seriesId === seriesId && item.seriesName === title);
        if (matches.length !== 1) throw new Error("SUBMIT_VERIFY_SERIES_NOT_UNIQUE");
        return Number(matches[0].seriesAuditStatus);
      }, { seriesId, title: variant.title });
      if (state === 5) throw new Error("KUAISHOU_DRAMA_NEW_SALE_AUDIT_REJECTED");
      if (![1, 2, 3, 4].includes(state)) throw new Error("KUAISHOU_DRAMA_NEW_SALE_AUDIT_STATUS_UNKNOWN");
      if ([2, 3, 4].includes(state)) {
        const missing = await readMissingKuaishouEpisodes(page, seriesId, task.episodeCount);
        if (missing.length) throw new Error(`KUAISHOU_DRAMA_NEW_SALE_EPISODES_MISSING: ${missing.join(",")}`);
        verified = true;
      }
      if (verified) {
        const remaining = 10_000 - (Date.now() - clickedAt);
        if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
        options.onSubmitCheckpoint?.({ variant: variant.kind, state: "confirmed" });
        log(options, `[kuaishou-drama] new-site submit verified: seriesId=${seriesId}; variant=${variant.kind}`);
        return;
      }
      await page.waitForTimeout(1_000);
    }
    throw new Error("KUAISHOU_DRAMA_NEW_SALE_SUBMIT_NOT_VERIFIED");
  } finally {
    const remaining = 10_000 - (Date.now() - clickedAt);
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
    endVerification?.();
  }
}
