import assert from "node:assert/strict";
import test from "node:test";
import { captionCropRegion } from "../src/repair/caption-crop.js";
import { assessCaptionRepair } from "../src/video-review/verify-caption-repair.js";

test("错字字幕整条裁出画面，保留原画幅比例并留出描边余量", () => {
  const caption = { x: 0.1, y: 0.7, width: 0.8, height: 0.05 };
  const crop = captionCropRegion(caption);
  assert.equal(crop.width, crop.height);
  assert.ok(crop.y + crop.height < caption.y);
  assert.ok(crop.width >= 0.45);
  assert.ok(crop.x >= 0 && crop.x + crop.width <= 1);
});

test("裁切结束帧恢复下一句字幕，不因浮点误差误判为残留", () => {
  const result = assessCaptionRepair([
    { seconds: 49.166667, caption: "", captionStatus: "absent", visual: "" },
    { seconds: 49.2, caption: "你给我回来", captionStatus: "readable", visual: "" },
  ], [49.166667, 49.2], ["问你是不是赵超凤霞大酒楼"], [{ start: 44.6333, end: 49.20000000000001 }], 30, 1);
  assert.equal(result.passed, true);
});

test("字幕覆盖过大或区域无效时不强行放大破坏构图", () => {
  assert.throws(() => captionCropRegion({ x: 0.1, y: 0.3, width: 0.8, height: 0.4 }), /过度放大/);
  assert.throws(() => captionCropRegion({ x: 0.9, y: 0.7, width: 0.2, height: 0.1 }), /超出画面/);
});
