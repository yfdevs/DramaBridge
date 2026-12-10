import { isCommercialPosterTitleDetected, type CommercialPosterTextValidation, type CommercialPosterTextValidationResult } from "@dramabridge/media-assets";

// OCR uncertainty is not evidence that a generated poster is unusable.
export function evaluateBaiduCoverReview(
  title: string,
  review: CommercialPosterTextValidation & { titleEvidence?: "clear" | "uncertain" },
): CommercialPosterTextValidationResult {
  const failures: string[] = [];
  const warnings = [...(review.warnings ?? [])];
  const titleDetected = isCommercialPosterTitleDetected(title, review.detectedTexts);
  if (!titleDetected && (!review.titlePresent || !review.titleReadable || review.titleSeverelyIncorrect)) {
    const reason = review.titleSeverelyIncorrect ? "剧名存在明显错字或漏字" : "剧名缺失或无法辨认";
    (review.titleEvidence === "clear" ? failures : warnings).push(reason);
  }
  for (const issue of review.blockingIssues ?? []) {
    const clearOverlay = review.hasProhibitedOverlay
      && /联系方式|手机号|微信号|账号|广告|引流|二维码|水印|平台标志|品牌标志|尺寸标注|分辨率|相机参数|操作按钮|伪界面/u.test(issue);
    const unrelatedTitle = review.hasClearlyUnrelatedOrGibberishText
      && /其他作品|另一部作品|其他剧名|另一部剧名/u.test(issue);
    const negated = /未发现|未检测到|没有|未见|无法确认|不确定|疑似/u.test(issue);
    ((clearOverlay || unrelatedTitle) && !negated ? failures : warnings).push(issue);
  }
  if (review.hasProhibitedOverlay || review.hasClearlyUnrelatedOrGibberishText) {
    warnings.push("验图报告了额外文字；仅明确的广告、水印、二维码、技术界面或其他作品名会阻断");
  }
  return { passed: failures.length === 0, failures: [...new Set(failures)], warnings: [...new Set(warnings)] };
}
