import assert from "node:assert/strict";
import test from "node:test";
import { evaluateBaiduCoverReview } from "../../src/shared/cover-review.js";

const good = {
  titlePresent: true, titleReadable: true, titleSeverelyIncorrect: false,
  hasProhibitedOverlay: false, hasClearlyUnrelatedOrGibberishText: false,
  detectedTexts: ["余生", "由我放映"], blockingIssues: [], warnings: [],
};

test("accepts split titles, punctuation changes and supporting copy despite inconsistent OCR flags", () => {
  const result = evaluateBaiduCoverReview("余生，由我放映", {
    ...good, titlePresent: false, titleReadable: false, titleSeverelyIncorrect: true,
    titleEvidence: "clear", hasClearlyUnrelatedOrGibberishText: true,
    blockingIssues: ["底部宣传语：爱与重逢", "装饰小字疑似乱码"],
  });
  assert.equal(result.passed, true);
  assert.ok(result.warnings.includes("底部宣传语：爱与重逢"));
});

test("OCR uncertainty warns while confirmed missing or incorrect titles still block", () => {
  const uncertain = { ...good, detectedTexts: [], titlePresent: false, titleReadable: false };
  assert.equal(evaluateBaiduCoverReview("余生由我放映", uncertain).passed, true);
  assert.equal(evaluateBaiduCoverReview("余生由我放映", { ...uncertain, titleEvidence: "uncertain" }).passed, true);
  assert.equal(evaluateBaiduCoverReview("余生由我放映", { ...uncertain, titleEvidence: "clear" }).passed, false);
  assert.equal(evaluateBaiduCoverReview("余生由我放映", {
    ...good, detectedTexts: ["余生由你放映"], titleSeverelyIncorrect: true, titleEvidence: "clear",
  }).passed, false);
});

test("requires concrete overlay evidence and keeps uncertainty nonblocking", () => {
  assert.equal(evaluateBaiduCoverReview("余生由我放映", { ...good, hasProhibitedOverlay: true }).passed, true);
  assert.equal(evaluateBaiduCoverReview("余生由我放映", {
    ...good, hasProhibitedOverlay: true, blockingIssues: ["右下角有扫码关注二维码"],
  }).passed, false);
  assert.equal(evaluateBaiduCoverReview("余生由我放映", {
    ...good, hasClearlyUnrelatedOrGibberishText: true, blockingIssues: ["顶部另一部剧名：《错误作品》"],
  }).passed, false);
  assert.equal(evaluateBaiduCoverReview("余生由我放映", {
    ...good, hasProhibitedOverlay: true, blockingIssues: ["疑似水印但无法确认", "未发现二维码"],
  }).passed, true);
});
