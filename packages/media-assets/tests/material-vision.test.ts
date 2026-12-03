import test from "node:test";
import assert from "node:assert/strict";
import {
  isRawMaterialPath,
  posterTextMatchesTitle,
  selectVisualPosters,
  type VisualImage,
} from "../src/material-vision.js";

function image(
  file: string,
  width: number,
  height: number,
  kind: VisualImage["kind"] = "poster",
): VisualImage {
  return { file, width, height, kind, margin: 0.1, similarity: 0.8 };
}
test("each requested direction picks one usable crop regardless of order or file size", () => {
  const images = [
    image("other", 3600, 4800, "other"),
    image("square", 1080, 1080),
    image("low", 300, 400),
    image("tall", 1080, 3000),
    image("best", 1080, 1440),
    image("wide", 1440, 1080),
  ];
  for (const input of [images, [...images].reverse()]) {
    assert.equal(selectVisualPosters(input).portrait?.file, "best");
    assert.equal(selectVisualPosters(input).landscape?.file, "wide");
  }
  assert.equal(selectVisualPosters(images, 9 / 16).portrait?.file, "tall");
  assert.equal(selectVisualPosters([images[0], images[1]]).portrait, undefined);
});

test("equal-size poster versions favor the sharper candidate and break ties deterministically", () => {
  const soft = { ...image("a", 900, 1200), sharpness: 1 };
  const crisp = { ...image("b", 900, 1200), sharpness: 3 };
  assert.equal(selectVisualPosters([soft, crisp]).portrait?.file, "b");
  assert.equal(selectVisualPosters([crisp, { ...crisp, file: "a" }]).portrait?.file, "a");
});

test("keeps raw role, scene and prop originals out while permitting a nested editing screenshot", () => {
  assert.equal(isRawMaterialPath("版权/3.人物、场景、道具/道具原图/手机.png"), true);
  assert.equal(isRawMaterialPath("剧名/人物图/张三.png"), true);
  assert.equal(isRawMaterialPath("人物场景道具/生成记录/1.png"), false);
  assert.equal(isRawMaterialPath("人物出场了/封面.png"), false);
});
test("checks the whole visible title across boxes, normalizing numeric captions", () => {
  assert.equal(
    posterTextMatchesTitle(
      "逼我女儿白干，还想让我投三千万",
      ["逼我女儿白千。", "无关", "还想让我投3000万"],
      true,
    ),
    true,
  );
  assert.equal(posterTextMatchesTitle("满堂灯火待新人", ["万米求救局"]), false);
  assert.equal(posterTextMatchesTitle("万米求救局", ["万米求救局第二季"]), false);
  assert.equal(posterTextMatchesTitle("满堂灯火待新人", []), false);
  assert.equal(posterTextMatchesTitle("南诏烈姝", ["南沼烈姝"]), false);
  assert.equal(posterTextMatchesTitle("南诏烈姝", ["南沼烈姝"], true), true);
  assert.equal(posterTextMatchesTitle("山河与你同在", ["与你同在", "山河"]), true);
});

test("matches stacked single glyphs but rejects changed titles and separated season markers", () => {
  assert.equal(posterTextMatchesTitle("回收站来了个真少爷", ["真少爷", "回收站来了个"]), true);
  assert.equal(
    posterTextMatchesTitle("一视同仁的年终奖我发了个零", [
      "零",
      "我发了个",
      "年终奖",
      "一视同仁的",
    ]),
    true,
  );
  assert.equal(posterTextMatchesTitle("万米求救局", ["万米求救局", "第二季"]), false);
  assert.equal(
    posterTextMatchesTitle(
      "替嫁深山我把荒山种成名字",
      ["替嫁深山", "我把荒山", "种成了名字"],
      true,
    ),
    false,
  );
});

test("accepts the printed drama title alongside the promotional subtitle", () => {
  assert.equal(posterTextMatchesTitle("两根野山参", ["两根野山参", "揭穿她的算计"]), true);
});

test("source-confirmed artwork can use independent OCR fragments from both ends or a detached glyph", () => {
  assert.equal(posterTextMatchesTitle("别墅里的八口人", ["林家别墅", "别墅里的", "人"], true), true);
  assert.equal(posterTextMatchesTitle("别墅里的八口人", ["别墅里的", "人"]), false);
  assert.equal(posterTextMatchesTitle("刀锋遇繁花", ["繁花", "遇", "刀锋繁花"], true), true);
  assert.equal(posterTextMatchesTitle("刀锋遇繁花", ["繁花", "刀锋繁花"], true), false);
  assert.equal(posterTextMatchesTitle("别墅里的八口人", ["别墅里的", "人", "第二季"], true), false);
});
