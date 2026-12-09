import { z } from "zod";
import type { CaptionBox } from "./caption-crop.js";

export const captionStyleSchema = z.strictObject({
  fontFamily: z.enum(["Microsoft YaHei", "SimHei", "SimSun", "Arial"]),
  fontSize: z.number().min(0.01).max(0.15),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  outlineColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  outlineWidth: z.number().min(0).max(0.015),
  bold: z.boolean(),
});
export type CaptionStyle = z.infer<typeof captionStyleSchema>;

// Transparent lettering, positioned in the original frame after the old text is cropped out.
export function captionOverlaySvg(width: number, height: number, box: CaptionBox, text: string, style: CaptionStyle) {
  const lines = text.split(/\r?\n/);
  const longest = Math.max(...lines.map(line => Array.from(line).length));
  const size = Math.min(style.fontSize * height, box.width * width / Math.max(1, longest));
  const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const x = (box.x + box.width / 2) * width, center = (box.y + box.height / 2) * height;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><g text-anchor="middle" font-family="${style.fontFamily}" font-weight="${style.bold ? 700 : 400}" font-size="${size}" fill="${style.color}" stroke="${style.outlineColor}" stroke-width="${style.outlineWidth * height}" stroke-linejoin="round" paint-order="stroke">` +
    lines.map((line, index) => `<text x="${x}" y="${center + (index - (lines.length - 1) / 2) * size * 1.2 + size * 0.35}">${xml(line)}</text>`).join("") + "</g></svg>";
}
