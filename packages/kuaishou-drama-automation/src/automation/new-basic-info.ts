import type { Page } from "playwright";
import type { KuaishouDramaPublishVariant, KuaishouDramaRuntimeOptions, KuaishouDramaTaskConfig } from "../shared/types.js";
import { resolveKuaishouDramaCoverFile } from "../shared/cover-materials.js";
import { kuaishouAuthorizationPromotionFile, kuaishouCopyrightDeclarationFile } from "../shared/fixed-assets.js";
import { resolveUploadAssetFile } from "./upload/remote-assets.js";
import { fillNewKuaishouDate, newKuaishouField, selectNewKuaishouOption, selectNewKuaishouRadio, uploadNewKuaishouFile } from "./new-form-controls.js";
import { kuaishouDramaCategoryRenames, kuaishouDramaPlotRenames } from "../shared/content-labels.js";
import { log } from "./browser-session.js";
import { prepareNewKuaishouCropImage } from "./new-image-crop.js";

export function newKuaishouSummary(summary: string) {
  if (summary.length <= 200) return summary;
  const prefix = summary.slice(0, 200);
  const boundary = Math.max(prefix.lastIndexOf("。"), prefix.lastIndexOf("！"), prefix.lastIndexOf("？"));
  return boundary >= 100 ? prefix.slice(0, boundary + 1) : prefix.slice(0, 199) + "…";
}

export async function fillNewKuaishouBasicInfo(page: Page, task: KuaishouDramaTaskConfig, variant: KuaishouDramaPublishVariant, options: KuaishouDramaRuntimeOptions) {
  if (variant.title.length > 20) throw new Error(`快手新版标题最多20字，请调整任务标题：${variant.title}`);
  await page.locator("#miniSeriesTitle").fill(variant.title);
  const summary = newKuaishouSummary(task.summary);
  if (summary !== task.summary) log(options, "[kuaishou-drama] 新版简介限制200字，使用首段完整句子摘要");
  await page.locator("#description").fill(summary);
  const cover = await resolveUploadAssetFile(resolveKuaishouDramaCoverFile(task, variant.kind), options, "new-drama-cover", "drama cover");
  await uploadNewKuaishouFile(page, newKuaishouField(page, "漫剧封面"), await prepareNewKuaishouCropImage(cover, "drama", options), options, true);
  await selectNewKuaishouOption(page, "audienceGender", task.genderChannel);
  await selectNewKuaishouOption(page, "miniSeriesTagIdList", task.categories.map(value => (kuaishouDramaCategoryRenames as Record<string, string>)[value] ?? value));
  await selectNewKuaishouOption(page, "plotList", task.plotTags.map(value => (kuaishouDramaPlotRenames as Record<string, string>)[value] ?? value));
  await selectNewKuaishouOption(page, "productMethod", task.productionMethod);
  await selectNewKuaishouOption(page, "authorDeclaration", task.authorDeclaration);
  await selectNewKuaishouRadio(page, "updateEnd", task.isCompleted === "是" ? "已完结" : "未完结");
  await selectNewKuaishouRadio(page, "hasSeriesCollection", "否");
  await selectNewKuaishouRadio(page, "allSceneShowFlag", task.fullSceneDisplay);
  await selectNewKuaishouRadio(page, "copyrightProofType", task.copyrightProofType);
  if (task.copyrightProofType === "授权版权") {
    await uploadNewKuaishouFile(page, newKuaishouField(page, "授权推广文件"), kuaishouAuthorizationPromotionFile, options);
    await selectNewKuaishouRadio(page, "hasSubAuthorizationRight", task.sublicensingRight);
    await fillNewKuaishouDate(page, "copyrightProofValidStartTime", task.copyrightValidityStartDate);
    await fillNewKuaishouDate(page, "copyrightProofValidEndTime", task.copyrightValidityEndDate);
  }
  const materialSelect = page.locator(".ant-select").filter({ hasText: "请选择版权证明类型" });
  await materialSelect.locator(".ant-select-selector").click();
  await page.locator(".ant-select-dropdown:visible .ant-select-item-option").filter({ hasText: /^短剧制作协议 \/ 权属声明$/ }).click();
  await page.locator("#miniSeriesTitle").click();
  const material = page.locator('[class*="materialBlock___"]').filter({ hasText: "短剧制作协议 / 权属声明" });
  await uploadNewKuaishouFile(page, material, kuaishouCopyrightDeclarationFile, options);
  await selectNewKuaishouRadio(page, "hasFilingNo", "无备案号");
  await selectNewKuaishouRadio(page, "productionForm", "竖屏");
  await selectNewKuaishouRadio(page, "revolutionHistorySpecialTheme", task.specialSubjectInvolved);
  await fillNewKuaishouDate(page, "productionDate", String(task.productionYear));
  await page.locator("#productionCost").fill(String(task.productionCostWan));
  await page.locator("#episodeAvgTime").fill(String(task.averageEpisodeDurationMinutes));
  for (const [prefix, name] of [["directorInfoList_0", task.directorName], ["screenwriterInfoList_0", task.screenwriterName], ["producerInfo", task.producerName]]) {
    await page.locator(`[id="${prefix}_name"]`).fill(name);
    await selectNewKuaishouOption(page, `${prefix}_gender`, "男");
  }
  for (let index = 0; index < task.broadcastPaths.length; index++) {
    if (index > 0) await page.getByRole("button", { name: /添加播出平台/ }).click();
    await page.locator(`#displayInfoList_${index}_displayPlatform`).fill(task.broadcastPlatform);
    await selectNewKuaishouOption(page, `displayInfoList_${index}_displayChannel`, task.broadcastPaths[index]);
    await fillNewKuaishouDate(page, `displayInfoList_${index}_displayDate`, task.broadcastDate);
  }
  await page.locator("#productionOrg").fill(task.productionOrganization);
  await page.getByRole("button", { name: "下一步", exact: true }).click();
  await page.waitForURL(/\/create\/episode-info\?/, { timeout: 60_000 });
  log(options, "[kuaishou-drama] 新版基础信息已保存，进入剧集信息");
}
