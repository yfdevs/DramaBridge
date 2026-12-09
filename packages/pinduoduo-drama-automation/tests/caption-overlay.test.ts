import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { captionOverlaySvg } from "../src/repair/caption-overlay.js";
import { assessCaptionRepair } from "../src/video-review/verify-caption-repair.js";

test("补字图层透明、白字黑描边，使用原字幕位置和匹配字号", async () => {
  const svg = captionOverlaySvg(720, 1280, { x: 0.1, y: 0.69, width: 0.8, height: 0.065 }, "问你是不是照抄凤霞大酒楼", {
    fontFamily: "Microsoft YaHei", fontSize: 0.04, color: "#FFFFFF", outlineColor: "#000000", outlineWidth: 0.003, bold: true,
  });
  assert.ok(!svg.includes("<rect"), "字幕不应有黑底");
  assert.match(svg, /paint-order="stroke"/);
  const {data,info} = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer({resolveWithObject:true});
  assert.equal(info.channels, 4);
  assert.equal(data[3], 0, "画布角落透明");
  assert.ok(data.some((value,index) => index % 4 === 3 && value > 0), "实际渲染了文字");
});

test("新字幕只在原句时机出现，旧错字、漏补与额外字幕都不能通过复检", () => {
  const hidden=[{start:0,end:3}], restored=[{start:1,end:2,text:"我会照抄"}];
  const rows=[{seconds:0.5,caption:"",captionStatus:"absent" as const,visual:""},
    {seconds:1.5,caption:"我会照抄",captionStatus:"readable" as const,visual:""},
    {seconds:2.5,caption:"",captionStatus:"absent" as const,visual:""}];
  const verify=(readings:typeof rows)=>assessCaptionRepair(readings,[0.5,1.5,2.5],["我会赵超"],hidden,30,1,[],restored);
  assert.equal(verify(rows).passed,true);
  assert.equal(verify(rows.map(r=>r.seconds===1.5?{...r,caption:"我会赵超"}:r)).passed,false);
  assert.equal(verify(rows.map(r=>r.seconds===1.5?{...r,caption:""}:r)).passed,false);
  assert.equal(verify(rows.map(r=>r.seconds===2.5?{...r,caption:"我会照抄"}:r)).passed,false);
});
