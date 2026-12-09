import assert from "node:assert/strict";
import test from "node:test";
import { alignSpeechBounds, captionState, cutJoinTimes, findCaptionBounds, retainedOutputSpans } from "../src/video-review/caption-boundaries.js";

test("字幕早于ASR出现并跨镜头延留时，按实际帧范围剪除而不是固定补时", async () => {
  const result = await findCaptionBounds({ start: 19.44, end: 21.28 }, 33.46, 25,
    async frames => frames.map(frame => frame >= 471 && frame <= 543 ? "target" : "clean"));
  assert.ok(result.start <= 471 / 25);
  assert.ok(result.end > 543 / 25);
  assert.ok(result.end > 21.28);
  assert.equal(alignSpeechBounds(result, [{ start: 17.2, end: 19.44 }, { start: 19.44, end: 21.28 },
    { start: 21.28, end: 23.36 }], [], 33.46).end, 23.36);
});

test("空识字结果不能充当无字幕证据，未知边界停止自动剪辑", async () => {
  assert.equal(captionState({ seconds: 1, caption: "", visual: "" }, "死罪"), "uncertain");
  assert.equal(captionState({ seconds: 1, caption: "", visual: "", captionStatus: "absent" }, "死罪"), "clean");
  assert.equal(captionState({ seconds: 1, caption: "怎能凭此定我的死罪", visual: "", captionStatus: "readable" }, "怎能凭此定我的死罪"), "target");
  assert.equal(captionState({ seconds: 1, caption: "恶毒", visual: "", captionStatus: "readable" }, "简直恶毒"), "target");
  await assert.rejects(findCaptionBounds({ start: 1, end: 2 }, 4, 25, async () => ["uncertain"]), /无法确认/);
});

test("重叠删除区间归并后，准确映射成片切点", () => {
  assert.deepEqual(cutJoinTimes([{ start: 10, end: 12 }, { start: 11, end: 14 }, { start: 20, end: 21 }]), [10, 16]);
  assert.deepEqual(retainedOutputSpans({ start: 11, end: 16 }, [{ start: 10, end: 12 }, { start: 14, end: 15 }]),
    [{ start: 10, end: 12 }, { start: 12, end: 13 }]);
});

test("字幕短暂消失后再次出现，不能把中间空白误当作最终结束", async () => {
  const result = await findCaptionBounds({ start: 1, end: 2 }, 5, 30, async frames => frames.map(frame =>
    (frame >= 30 && frame <= 60) || (frame >= 66 && frame <= 78) ? "target" : "clean"));
  assert.ok(result.start <= 1);
  assert.ok(result.end > 78 / 30);
});

test("目标内部模糊帧被保守纳入删除，不能当作字幕已经消失", async () => {
  const result = await findCaptionBounds({ start: 1, end: 2 }, 5, 30, async frames => frames.map(frame =>
    frame >= 30 && frame <= 60 ? "target" : frame >= 61 && frame <= 66 ? "uncertain" : "clean"));
  assert.ok(result.end > 66 / 30);
});
