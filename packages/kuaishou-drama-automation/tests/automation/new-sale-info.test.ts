import assert from "node:assert/strict";
import test from "node:test";
import { newKuaishouSaleExpectation, validateNewKuaishouSaleRequest } from "../../src/automation/new-sale-info.js";
import type { KuaishouDramaPublishVariant } from "../../src/shared/types.js";

const task = { episodeCount: 10 };
const paid: KuaishouDramaPublishVariant = {
  kind: "full-paid", title: "测试短剧", saleMode: "全剧付费", fullDramaPriceYuan: 4.9,
  episodePriceRanges: [{ startEpisode: 1, endEpisode: 7, price: "免费" }, { startEpisode: 8, endEpisode: 10, price: "付费" }],
};
const ad: KuaishouDramaPublishVariant = {
  kind: "ad-unlock", title: "测试短剧", saleMode: "观看广告解锁",
  episodePriceRanges: [{ startEpisode: 1, endEpisode: 1, price: "免费" }, { startEpisode: 2, endEpisode: 10, price: "付费" }],
};

void test("sale expectation preserves seven free IAP episodes and yuan-to-fen conversion", () => {
  assert.deepEqual(newKuaishouSaleExpectation(task, paid), { revenueType: 1, startEpisode: 8, priceYuan: 4.9, priceFen: 490 });
  assert.deepEqual(newKuaishouSaleExpectation(task, ad), { revenueType: 2, startEpisode: 2, priceYuan: undefined, priceFen: undefined });
});

void test("single final submit payload must match series identity, unlock range and monetization", () => {
  const contentOnly = { assetCreateScene: 0, assetPromotionType: 2, transSaleTypeFlag: false, seriesOnlineType: 0 };
  const body = { ...contentOnly, seriesId: 123, submitType: 1, unlockStart: 8, saleInfo: { revenueType: 1, seriesPrice: 490, iapSaleMode: 1 } };
  assert.doesNotThrow(() => validateNewKuaishouSaleRequest(body, 123, task, paid));
  for (const changes of [{ seriesId: 999 }, { submitType: 2 }, { unlockStart: 1 }, { assetPromotionType: 1 }, { assetPromotionType: 3 }, { transSaleTypeFlag: true }, { seriesOnlineType: 1 }, { seriesOnlineType: 2 }, { assetPromotionInfo: { bindDspAccountIdList: [999] } }, { saleInfo: { revenueType: 1, seriesPrice: 4.9, iapSaleMode: 1 } }]) {
    assert.throws(() => validateNewKuaishouSaleRequest({ ...body, ...changes }, 123, task, paid), /PAYLOAD_MISMATCH/);
  }
  const adBody = { ...contentOnly, seriesId: 123, submitType: 1, unlockStart: 2, saleInfo: { revenueType: 2, adUnlockCount: 1 } };
  assert.doesNotThrow(() => validateNewKuaishouSaleRequest(adBody, 123, task, ad));
  assert.throws(() => validateNewKuaishouSaleRequest({ ...adBody, saleInfo: { revenueType: 2, adUnlockCount: 10 } }, 123, task, ad), /PAYLOAD_MISMATCH/);
});

void test("all-free short tasks fail explicitly instead of charging an episode to satisfy the new form", () => {
  assert.throws(() => newKuaishouSaleExpectation({ episodeCount: 7 }, { ...paid, episodePriceRanges: [{ startEpisode: 1, endEpisode: 7, price: "免费" }] }), /FREE_ONLY_UNSUPPORTED/);
  assert.throws(() => newKuaishouSaleExpectation(task, { ...paid, episodePriceRanges: [{ startEpisode: 8, endEpisode: 9, price: "付费" }] }), /RANGE_INVALID/);
});
