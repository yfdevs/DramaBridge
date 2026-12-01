import test from "node:test";
import assert from "node:assert/strict";
import { parseWorkbuddyCatalog, promotionActive } from "../../electron/platforms/pinduoduo-drama/workbuddy-catalog";

test("free models remain distinct from paid variants and expired promotions disappear", () => {
  const catalog = {
    agents: [{ name: "cli", models: ["paid", "free"] }],
    models: [{ id: "paid", name: "Same name", credits: "x0.1" }, { id: "free", name: "Same name", credits: "x0.00" }, { id: "other", supportsToolCall: true }],
    modelPromotions: [{ enabled: true, modelIds: ["free"], badge: { label: "限时免费" }, schedule: { validFrom: "2026-11-16T00:00:00+08:00", validUntil: "2026-12-01T00:00:00+08:00" } }],
  };
  const active = parseWorkbuddyCatalog(catalog, new Date("2026-11-26T12:00:00+08:00"));
  assert.equal(active.length, 3); assert.equal(active.filter(model => model.selectable).length, 2);
  assert.equal(active.find(model => model.id === "free")?.promotion, "限时免费");
  assert.equal(active.find(model => model.id === "paid")?.promotion, "");
  assert.equal(parseWorkbuddyCatalog(catalog, new Date("2026-12-01T00:00:00+08:00"))[1]?.promotion, "");
});

test("night discounts respect the supplied timezone and cross-midnight interval", () => {
  const promotion = { enabled: true, schedule: { timezone: "Asia/Shanghai", daily: [{ start: "23:00", end: "7:50" }] } };
  assert.equal(promotionActive(promotion, new Date("2026-11-26T00:00:00+08:00")), true);
  assert.equal(promotionActive(promotion, new Date("2026-11-26T12:00:00+08:00")), false);
});
