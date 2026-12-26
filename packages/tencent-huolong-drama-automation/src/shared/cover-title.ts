/// <reference lib="es2022.intl" />
import { createCanvas, GlobalFonts, loadImage, type SKRSContext2D } from "@napi-rs/canvas";
import { readFile, writeFile } from "node:fs/promises";

function titleStyle(theme: string) {
  if (["古风", "历史", "武侠", "仙侠", "玄幻"].includes(theme))
    return { fonts: ["KaiTi", "Kaiti SC", "STKaiti"], accent: "#f1c87c" };
  if (["言情", "青春"].includes(theme))
    return { fonts: ["Songti SC", "SimSun", "Noto Serif CJK SC"], accent: "#ffc4bc" };
  if (["悬疑", "末世", "灵异", "异能", "系统"].includes(theme))
    return { fonts: ["Microsoft YaHei", "PingFang SC"], accent: "#b3d8ea" };
  return { fonts: ["Songti SC", "SimSun", "Noto Serif CJK SC"], accent: "#f4dbb4" };
}

function chineseFont(theme: string) {
  return [...titleStyle(theme).fonts, "Microsoft YaHei", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans CJK SC", "SimHei", "SimSun"]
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

export function layoutHuolongTitle(ctx: SKRSContext2D, title: string, width: number, height: number, theme = "") {
  const family = chineseFont(theme);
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
  // Keep the whole title inside the bottom quarter, including multiline titles.
  const layouts = Array.from({ length: Math.min(3, Math.max(1, Math.floor(chars.length / 3))) }, (_, i) => {
    const lines = splitTitle(chars, i + 1, wordEnds);
    const widest = Math.max(...lines.map(line => ctx.measureText(line).width));
    const size = Math.floor(Math.min(width * 0.80 * 100 / widest, width * 0.15,
      height * 0.135, height * 0.23 / (1 + i * 1.14)));
    return { lines, size, score: size / (1 + i * 0.38) };
  });
  const { lines, size } = layouts.sort((a, b) => b.score - a.score)[0]!;
  ctx.font = `bold ${size}px "${family}"`;
  ctx.textAlign = "center";
  const metrics = lines.map(text => ctx.measureText(text));
  const lineHeight = size * 1.14;
  const firstBaseline = height * 0.91 - metrics[metrics.length - 1]!.actualBoundingBoxDescent - (lines.length - 1) * lineHeight;
  return lines.map((text, i) => {
    const bounds = metrics[i]!;
    return {
      text, size,
      x: (width + bounds.actualBoundingBoxLeft - bounds.actualBoundingBoxRight) / 2,
      y: firstBaseline + i * lineHeight,
    };
  });
}

/** Draw the claimed publication title verbatim, independent of the image model's spelling. */
export async function typesetHuolongTitle(file: string, title: string, loadCoverFont?: () => Promise<Buffer>, theme = "") {
  if (!chineseFont(theme) && loadCoverFont) {
    const bytes = await loadCoverFont();
    if (!chineseFont(theme)) GlobalFonts.register(bytes);
  }
  const image = await loadImage(await readFile(file));
  const { width, height } = image;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const lines = layoutHuolongTitle(ctx, title, width, height, theme);
  const first = lines[0]!;
  const top = first.y - ctx.measureText(first.text).actualBoundingBoxAscent;
  const shade = ctx.createLinearGradient(0, top - height * 0.16, 0, height);
  shade.addColorStop(0, "rgba(9,12,20,0)");
  shade.addColorStop(0.55, "rgba(9,12,20,0.49)");
  shade.addColorStop(1, "rgba(9,12,20,0.76)");
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, width, height);
  ctx.lineJoin = "round";
  for (const { text, x, y, size } of lines) {
    const ink = ctx.createLinearGradient(0, y - size * 0.85, 0, y + size * 0.16);
    ink.addColorStop(0, "#fffefa");
    ink.addColorStop(0.42, "#fffaf2");
    ink.addColorStop(1, titleStyle(theme).accent);
    ctx.fillStyle = ink;
    ctx.strokeStyle = "rgba(12,14,20,0.62)";
    ctx.lineWidth = size * 0.022;
    ctx.shadowColor = "rgba(12,6,14,0.82)";
    ctx.shadowBlur = size * 0.075;
    ctx.shadowOffsetY = size * 0.035;
    ctx.strokeText(text, x, y);
    ctx.shadowColor = "transparent";
    // Reinforce fine serif and brush strokes when scaled down in the feed.
    ctx.strokeStyle = ink;
    ctx.lineWidth = size * 0.012;
    ctx.strokeText(text, x, y);
    ctx.fillText(text, x, y);
  }
  const bytes = await canvas.encode("jpeg", 96);
  if (bytes.length > 9_500_000) throw new Error("排版后的腾讯封面超出上传大小限制");
  await writeFile(file, bytes);
}
