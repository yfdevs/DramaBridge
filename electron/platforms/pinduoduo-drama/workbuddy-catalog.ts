import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";

const promotionSchema = z.object({
  enabled: z.boolean().optional(), modelIds: z.array(z.string()).optional(), priority: z.number().optional(),
  badge: z.object({ label: z.string().optional() }).optional(),
  hover: z.object({ textZh: z.string().optional() }).optional(),
  schedule: z.object({ validFrom: z.string().optional(), validUntil: z.string().optional(), timezone: z.string().optional(),
    daily: z.array(z.object({ start: z.string(), end: z.string() })).optional(),
  }).optional(),
});
const productSchema = z.object({
  models: z.array(z.object({ id: z.string(), name: z.string().optional(), credits: z.string().optional(), descriptionZh: z.string().optional(), supportsToolCall: z.boolean().optional() })),
  agents: z.array(z.object({ name: z.string(), models: z.array(z.string()).optional() })).optional(),
  modelPromotions: z.array(promotionSchema).optional(),
});

export function promotionActive(promotion: z.infer<typeof promotionSchema>, now: Date) {
  if (!promotion.enabled) return false;
  const schedule = promotion.schedule;
  if (!schedule) return true;
  if (schedule.validFrom && !(now.getTime() >= Date.parse(schedule.validFrom))) return false;
  if (schedule.validUntil && !(now.getTime() < Date.parse(schedule.validUntil))) return false;
  if (!schedule.daily?.length) return true;
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: schedule.timezone || "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
    const minutes = Number(parts.find(part => part.type === "hour")?.value) * 60 + Number(parts.find(part => part.type === "minute")?.value);
    const minute = (value: string) => { const [hour, min] = value.split(":").map(Number); return hour * 60 + min; };
    return schedule.daily.some(range => minute(range.start) > minute(range.end) ? minutes >= minute(range.start) || minutes < minute(range.end) : minutes >= minute(range.start) && minutes < minute(range.end));
  } catch { return false; }
}

export function parseWorkbuddyCatalog(value: unknown, now = new Date()) {
  const product = productSchema.parse(value);
  const selectableIds = product.agents?.find(agent => agent.name === "cli")?.models ?? [];
  const selectable = new Set(selectableIds);
  const eligible = product.models.filter(model => selectable.has(model.id) || model.supportsToolCall === true);
  const byId = new Map(eligible.map(model => [model.id, model]));
  const ids = [...selectableIds, ...eligible.map(model => model.id).filter(id => !selectable.has(id))];
  return [...new Set(ids)].map(id => {
    const model = byId.get(id);
    const promotions = (product.modelPromotions ?? []).filter(promotion => promotion.modelIds?.includes(id) && promotionActive(promotion, now))
      .sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0));
    return { id, name: model?.name || (id === "auto" ? "Auto 自动选择" : id), credits: model?.credits || "", description: model?.descriptionZh || "",
      selectable: selectable.has(id), promotion: promotions[0]?.badge?.label || "", promotionDescription: promotions[0]?.hover?.textZh || "" };
  });
}

export async function readWorkbuddyCatalog(options: { configDir: string; authPath: string }) {
  const auth = z.object({ account: z.object({ uid: z.string() }) }).parse(JSON.parse(await readFile(options.authPath, "utf8")));
  const hash = createHash("md5").update("cloud_product_config_cache").digest("hex");
  const cacheSchema = z.array(z.object({ userId: z.string(), data: z.unknown(), ts: z.number() }));
  for (const prefix of ["wb_entry_", "entry_"]) {
    try {
      const cache = cacheSchema.parse(JSON.parse(await readFile(path.join(options.configDir, "local_storage", `${prefix}${hash}.info`), "utf8")));
      const row = cache.filter(row => row.userId === auth.account.uid).sort((left, right) => right.ts - left.ts)[0];
      if (row) return { models: parseWorkbuddyCatalog(row.data), syncedAt: row.ts };
    } catch { /* Try the older cache name; never change WorkBuddy's files. */ }
  }
  throw new Error("未找到当前 WorkBuddy 账号的云端模型目录，请先在 WorkBuddy 中刷新模型列表，再重试");
}
