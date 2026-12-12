/// <reference lib="es2022.intl" />
import { createCanvas, GlobalFonts, loadImage, type SKRSContext2D } from "@napi-rs/canvas";
import { readFile, writeFile } from "node:fs/promises";

function chineseFont() {
  return ["Microsoft YaHei", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans CJK SC", "SimHei", "SimSun"]
    .find(name => GlobalFonts.has(name));
}

function splitTitle(chars: string[], rows: number, wordEnds: Set<number>) {
  const lines: string[] = [];
  let start = 0;
  for (let remaining = rows; remaining > 1; remaining--) {
    const ideal = start + (chars.length - start) / remaining;
    const ends = [Math.floor(ideal), Math.ceil(ideal), Math.round(ideal) + 1, Math.round(ideal) - 1]
      .filter(end => end > start && end <= chars.length - remaining + 1);
    const penalty = (end: number) => {
      const before = chars[end - 1]!;
      const after = chars[end]!;
      if (/[，。、：！？；）》」』”.,!?]/u.test(after) || /[（《「『“]/u.test(before)) return 10;
      if (/[，、：！？,!? ]/u.test(before)) return Math.abs(ideal - end) - 1.2;
      return Math.abs(ideal - end) + (wordEnds.has(end) ? 0 : 1.1);
    };
    const end = ends.sort((a, b) => penalty(a) - penalty(b))[0]!;
    lines.push(chars.slice(start, end).join(""));
    start = end;
  }
  return [...lines, chars.slice(start).join("")];
}

export function layoutHuolongTitle(ctx: SKRSContext2D, title: string, width: number, height: number) {
  const family = chineseFont();
  if (!family) throw new Error("未找到可用的中文字体，无法为腾讯封面排版剧名");
  const chars = Array.from(title.trim());
  if (!chars.length) throw new Error("缺少腾讯封面剧名");
  const wordEnds = new Set<number>();
  let offset = 0;
  for (const { segment } of new Intl.Segmenter("zh-CN", { granularity: "word" }).segment(title.trim())) {
    offset += Array.from(segment).length;
    wordEnds.add(offset);
  }
  ctx.font = `bold 100px "${family}"`;
  // Pick the largest readable setting. Favor fewer rows for a near tie.
  const layouts = Array.from({ length: Math.min(3, Math.max(1, Math.floor(chars.length / 3))) }, (_, i) => {
    const lines = splitTitle(chars, i + 1, wordEnds);
    const widest = Math.max(...lines.map(line => ctx.measureText(line).width));
    const size = Math.floor(Math.min(width * 0.86 * 100 / widest, height * 0.30, height * 0.43 / (1 + i * 1.13)));
    return { lines, size, score: size / (1 + i * 0.08) };
  });
  const { lines, size } = layouts.sort((a, b) => b.score - a.score)[0]!;
  ctx.font = `bold ${size}px "${family}"`;
  ctx.textAlign = "center";
  return lines.map((text, i) => {
    const bounds = ctx.measureText(text);
    const center = height * 0.52 + (i - (lines.length - 1) / 2) * size * 1.13;
    return {
      text, size,
      x: (width + bounds.actualBoundingBoxLeft - bounds.actualBoundingBoxRight) / 2,
      y: center + (bounds.actualBoundingBoxAscent - bounds.actualBoundingBoxDescent) / 2,
    };
  });
}

/** Draw the claimed publication title verbatim, independent of the image model's spelling. */
export async function typesetHuolongTitle(file: string, title: string, loadCoverFont?: () => Promise<Buffer>) {
  if (!chineseFont() && loadCoverFont) {
    const bytes = await loadCoverFont();
    if (!chineseFont()) GlobalFonts.register(bytes);
  }
  const image = await loadImage(await readFile(file));
  const { width, height } = image;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const lines = layoutHuolongTitle(ctx, title, width, height);
  const shade = ctx.createLinearGradient(0, height * 0.19, 0, height * 0.85);
  shade.addColorStop(0, "rgba(12,10,22,0)");
  shade.addColorStop(0.5, "rgba(12,10,22,0.40)");
  shade.addColorStop(1, "rgba(12,10,22,0)");
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, width, height);
  ctx.lineJoin = "round";
  for (const { text, x, y, size } of lines) {
    const ink = ctx.createLinearGradient(0, y - size * 0.85, 0, y + size * 0.16);
    ink.addColorStop(0, "#fffefa");
    ink.addColorStop(0.58, "#fff4d4");
    ink.addColorStop(1, "#efc279");
    ctx.fillStyle = ink;
    ctx.strokeStyle = "#231720";
    ctx.lineWidth = size * 0.058;
    ctx.shadowColor = "rgba(12,6,14,0.82)";
    ctx.shadowBlur = size * 0.11;
    ctx.shadowOffsetY = size * 0.052;
    ctx.strokeText(text, x, y);
    ctx.shadowColor = "transparent";
    ctx.fillText(text, x, y);
  }
  const bytes = await canvas.encode("jpeg", 96);
  if (bytes.length > 9_500_000) throw new Error("排版后的腾讯封面超出上传大小限制");
  await writeFile(file, bytes);
}
