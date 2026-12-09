import assert from "node:assert/strict";
import test from "node:test";
import { canHideCaption, dedupeCaptionFindings, validateCaptionIssues, restoreCaptionInstruction } from "../src/video-review/caption-proofreading.js";
import { frameImageBatches } from "../src/video-review/media-evidence.js";

test("字幕和ASR同为同音错字时，独立语义校对仍能生成隐藏字幕计划", () => {
  const original = "问你是不是赵超凤霞大酒楼";
  const [finding] = validateCaptionIssues([{ startSeconds: 45.9, endSeconds: 47.9, original,
    suggestion: "问你是不是照抄凤霞大酒楼", reason: "上下文在讨论菜谱抄袭，这里需要动词而非人名", confidence: "high", kind: "homophone" }],
  { transcript: original, instructions: "校对字幕，不补字", captions: [{ seconds: 46.9, caption: original }] });
  assert.equal(finding?.status, "confirmed");
  assert.equal(finding?.tool, "HideCaption");
  assert.equal(finding?.captionQuote, original);
});

test("只在ASR中出现的错字及无依据的人名不能自动裁字幕", () => {
  const candidate = { startSeconds: 1, endSeconds: 2, original: "这叫千金坠", suggestion: "这叫千斤坠", reason: "物理术语", confidence: "high" as const, kind: "homophone" as const };
  const [finding] = validateCaptionIssues([candidate], { transcript: candidate.original, instructions: "校对", captions: [{ seconds: 1.5, caption: "这叫千斤坠" }] });
  assert.equal(finding?.status, "review");
  const [name] = validateCaptionIssues([{ ...candidate, original: "沈青言", kind: "proper-name" }],
    { transcript: "沈青言", instructions: "校对", captions: [{ seconds: 1.5, caption: "沈青言" }] });
  assert.equal(name?.status, "review");
});

test("用户已确认的整句错字允许OCR一字误读，但不猜写正确字", () => {
  const original = "问你是不是赵超凤霞大酒楼";
  const [finding] = validateCaptionIssues([{ startSeconds: 45.9, endSeconds: 47.9, original,
    suggestion: "", reason: "同音疑点", confidence: "review", kind: "homophone" }],
    { transcript: original, instructions: "用户已确认错字：" + original, captions: [{ seconds: 46.9, caption: "问你是不是赴超凤霞大酒楼" }] });
  assert.equal(finding?.status, "confirmed");
  assert.equal(finding?.tool, "HideCaption");
  assert.equal(finding?.captionQuote, "问你是不是赴超凤霞大酒楼");
});

test("高清图片按实际载荷拆批，避免四帧挤爆模型通道", () => {
  assert.deepEqual(frameImageBatches([{ data: "123456" }, { data: "123456" }, { data: "12" }], 10), [[0], [1, 2]]);
  assert.throws(() => frameImageBatches([{ data: "123456" }], 5), /超过识别通道容量/);
});

test("不当台词本身不是错别字，不能以校对名义仅隐藏字幕", () => {
  const original = "你们别给脸不要脸";
  const [finding] = validateCaptionIssues([{ startSeconds: 1, endSeconds: 2, original,
    suggestion: original, reason: "这是不礼貌台词", confidence: "high", kind: "other" }],
    { transcript: original, instructions: "检查字幕", captions: [{ seconds: 1.5, caption: original }] });
  assert.equal(finding?.status, "review");
  assert.equal(finding?.tool, "RequestReview");
});

test("综合模型的单方面错字判断不能绕过独立校对与原帧依据", () => {
  const issue = { captionQuote: "这叫千斤坠", startSeconds: 1, endSeconds: 2 };
  const input = { transcript: "这叫千金坠", instructions: "校对", captions: [{ seconds: 1.5, caption: "这叫千斤坠" }] };
  assert.equal(canHideCaption(issue, input, []), false);
  assert.equal(canHideCaption({ ...issue, captionQuote: "这叫千金坠" }, input, ["这叫千金坠"]), false);
});

test("同一字幕被多次诊断时归并，避免重复放大同一画面", () => {
  const item = { type: "字幕错别字", status: "confirmed", captionQuote: "问你是不是赵超凤霞大酒楼", startSeconds: 45.92, endSeconds: 47.92 };
  assert.equal(dedupeCaptionFindings([item, { ...item }]).length, 1);
  assert.equal(dedupeCaptionFindings([item, { ...item, startSeconds: 50, endSeconds: 52 }]).length, 2);
});

test("补字幕必须有独立确认的正确整句，确认原字幕有错不等于确认答案", () => {
  const original = "问你是不是赵超凤霞大酒楼";
  const input = { transcript: original, instructions: restoreCaptionInstruction + "\n用户已确认错字：" + original, captions: [{ seconds: 46.9, caption: original }] };
  const issue = { startSeconds: 45.9, endSeconds: 47.9, original, suggestion: "同音错字", reason: "上下文讨论抄袭菜谱", confidence: "high" as const, kind: "homophone" as const };
  assert.equal(validateCaptionIssues([issue], input)[0]?.status, "review");
  const [fixed] = validateCaptionIssues([{ ...issue, correctedText: "问你是不是照抄凤霞大酒楼" }], input);
  assert.equal(fixed?.tool, "RestoreCaption");
  assert.equal(fixed?.correctedCaption, "问你是不是照抄凤霞大酒楼");
  assert.equal(validateCaptionIssues([{ ...issue, correctedText: "疑似照抄" }], input)[0]?.status, "review");
  assert.equal(validateCaptionIssues([{ ...issue, correctedText: "今天去隔壁另外一家饭店吃饭" }], input)[0]?.status, "review");
});
