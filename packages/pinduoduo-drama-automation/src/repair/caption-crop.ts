export type CaptionBox = { x: number; y: number; width: number; height: number };

// A square in normalized coordinates preserves the source aspect ratio.
// Remove the whole subtitle band; never paint a replacement or stretch the image.
export function captionCropRegion(box: CaptionBox): CaptionBox {
  if (box.x < 0 || box.y < 0 || box.width <= 0 || box.height <= 0 ||
    box.x + box.width > 1 || box.y + box.height > 1) throw new Error("字幕区域超出画面");
  const margin = 0.015;
  const candidates = [
    { side: box.y - margin, anchor: "top" },
    { side: 1 - box.y - box.height - margin, anchor: "bottom" },
    { side: box.x - margin, anchor: "left" },
    { side: 1 - box.x - box.width - margin, anchor: "right" },
  ].sort((a, b) => b.side - a.side);
  const { side, anchor } = candidates[0]!;
  if (side < 0.45) throw new Error("移出字幕需要过度放大，保留人工复核以避免破坏构图");
  return { x: anchor === "left" ? 0 : anchor === "right" ? 1 - side : (1 - side) / 2,
    y: anchor === "top" ? 0 : anchor === "bottom" ? 1 - side : (1 - side) / 2, width: side, height: side };
}
