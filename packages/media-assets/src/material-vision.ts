import { copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import sharp from "sharp";
import { readAiImageSource } from "@dramabridge/ai";
import { readPosterTitleLines } from "./poster-title-ocr.js";
import { normalizeCommercialPosterText } from "./poster-text-validation.js";

export type VisualKind = "poster" | "jianying" | "production" | "other";
export type VisualImage = {
  file: string;
  width: number;
  height: number;
  kind: VisualKind;
  similarity: number;
  margin: number;
  sharpness?: number;
  exclusion?: "raw-asset" | "unverified-title";
};
const kinds: Record<string, VisualKind> = {
  P: "poster",
  J: "jianying",
  E: "production",
  O: "other",
};
function resourceDirectory() {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resources && existsSync(path.join(resources, "media-vision")))
    return path.join(resources, "media-vision");
  const require = createRequire(import.meta.url);
  return path.join(
    path.dirname(require.resolve("@dramabridge/media-assets/package.json")),
    "models",
    "clip-q8",
  );
}

async function loadVision() {
  const root = resourceDirectory();
  const { AutoProcessor, CLIPVisionModelWithProjection, RawImage } =
    await import("@huggingface/transformers");
  const local = { local_files_only: true };
  const [model, processor, binary, codes] = await Promise.all([
    CLIPVisionModelWithProjection.from_pretrained(root, {
      ...local,
      device: "cpu",
      dtype: "q8",
      session_options: { intraOpNumThreads: 4, interOpNumThreads: 1 },
    }),
    AutoProcessor.from_pretrained(root, local),
    readFile(path.join(root, "reference.f32")),
    readFile(path.join(root, "reference-labels.json"), "utf8"),
  ]);
  const labels: VisualKind[] = JSON.parse(codes).map((key: string) => kinds[key]);
  if (!labels.length || labels.some((x) => !x) || binary.byteLength !== labels.length * 1024 * 4)
    throw new Error("图片参考库格式异常");
  const vectors = new Float32Array(
    binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.byteLength),
  );
  async function embed(image: InstanceType<typeof RawImage>) {
    const { image_embeds } = await model(await processor(image));
    const vec = image_embeds.data as Float32Array;
    const norm = Math.sqrt(vec.reduce((s, x) => s + x * x, 0));
    return vec.map((x) => x / norm);
  }
  return async (file: string): Promise<VisualImage> => {
    const input = await readFile(file);
    const metadata = await sharp(input).metadata();
    let width = metadata.width,
      height = metadata.height;
    if ([5, 6, 7, 8].includes(metadata.orientation ?? 1)) [width, height] = [height, width];
    const frame = await sharp(input)
      .rotate()
      .flatten({ background: "#808080" })
      .resize(224, 224, { fit: "contain", background: "#808080" })
      .removeAlpha()
      .toColourspace("srgb")
      .raw()
      .toBuffer();
    const full = await embed(new RawImage(new Uint8ClampedArray(frame), 224, 224, 3));
    const displayInput =
      metadata.orientation && metadata.orientation !== 1
        ? await sharp(input).rotate().png().toBuffer()
        : input;
    const center = await embed(await RawImage.fromBlob(new Blob([new Uint8Array(displayInput)])));
    const scores = {
      poster: -Infinity,
      jianying: -Infinity,
      production: -Infinity,
      other: -Infinity,
    };
    for (const [row, kind] of labels.entries()) {
      let score = 0;
      for (let i = 0; i < 512; i++)
        score += full[i] * vectors[row * 1024 + i] + center[i] * vectors[row * 1024 + 512 + i];
      scores[kind] = Math.max(scores[kind], score / 2);
    }
    const [best, runnerUp] = (Object.keys(scores) as VisualKind[]).sort(
      (a, b) => scores[b] - scores[a],
    );
    // Compare acutance at a common scale; measure the image, excluding padding.
    let sharpness: number | undefined;
    if (best === "poster" || best === "other") {
      const scaled = await sharp(input)
        .rotate()
        .resize(256, 256, { fit: "inside" })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      sharpness = (await sharp(scaled.data, { raw: scaled.info }).stats()).sharpness;
    }
    return {
      file,
      width,
      height,
      kind: best,
      sharpness,
      similarity: scores[best],
      margin: scores[best] - scores[runnerUp],
    };
  };
}
let instance: ReturnType<typeof loadVision> | undefined;
let lane: Promise<unknown> = Promise.resolve();
const cached = new Map<string, Promise<VisualImage>>();
export async function classifyMaterialImage(file: string): Promise<VisualImage> {
  const info = await stat(file);
  const key = JSON.stringify([path.resolve(file), info.mtimeMs, info.size]);
  const hit = cached.get(key);
  if (hit) return hit;
  const work = lane.then(async () => {
    instance ??= loadVision().catch((error) => {
      instance = undefined;
      throw error;
    });
    return (await instance)(file);
  });
  lane = work.catch(() => {});
  cached.set(key, work);
  if (cached.size > 2048) cached.delete(cached.keys().next().value!);
  try {
    return await work;
  } catch (error) {
    cached.delete(key);
    throw error;
  }
}

export async function testLocalImageRecognition() {
  const root = resourceDirectory();
  // A fresh filename exercises inference on each click, even with warm model and image caches.
  const dir = await mkdtemp(path.join(tmpdir(), "dramabridge-vision-"));
  const file = path.join(dir, "self-test.png");
  try {
    await copyFile(path.join(root, "self-test.png"), file);
    const start = performance.now();
    try {
      const result = await classifyMaterialImage(file);
      if (!Number.isFinite(result.similarity)) throw new Error("分类模型返回了无效分数");
    } catch (error) {
      throw new Error(`素材分类失败：${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      for (const mode of ["normal", "detail"] as const) {
        const lines = await readPosterTitleLines(file, path.join(root, "title-ocr"), mode);
        if (!lines.some(line => line.text === "山海之间")) throw new Error("未读出测试剧名“山海之间”");
      }
    } catch (error) {
      throw new Error(`剧名识别失败：${error instanceof Error ? error.message : String(error)}`);
    }
    return { elapsedMs: Math.round(performance.now() - start) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** One finished poster per requested orientation. Prefer the target crop's usable pixels.
 * Squared aspect-ratio loss penalizes heavy cropping. The pixel cap avoids choosing
 * a very large, off-ratio image over a clean fit at delivery resolution. */
export function selectVisualPosters(
  images: VisualImage[],
  portraitRatio = 3 / 4,
  landscapeRatio = 4 / 3,
) {
  const choose = (portrait: boolean, ratio: number) => {
    const ranked = images.filter(
      (i) => i.kind === "poster" && i.width !== i.height && i.height > i.width === portrait,
    );
    const quality = (i: VisualImage) => {
      const fit = Math.min(i.width / i.height / ratio, (ratio * i.height) / i.width);
      return Math.min(1, (i.width * i.height * fit) / (1080 * 1440)) * fit;
    };
    return ranked.sort(
      (a, b) =>
        quality(b) - quality(a) ||
        (b.sharpness ?? 0) - (a.sharpness ?? 0) ||
        b.margin - a.margin ||
        a.file.localeCompare(b.file),
    )[0];
  };
  return { portrait: choose(true, portraitRatio), landscape: choose(false, landscapeRatio) };
}

export type MaterialVisionContext = {
  root: string;
  title: string;
};

export function isRawMaterialPath(file: string) {
  const parts = file.normalize("NFKC").split(/[\\/]/u);
  const name = parts.pop() ?? "";
  if (/工程截图|工程图|制作截图|生成记录|screenshot/iu.test(name)) return false;
  for (const part of parts.reverse()) {
    const label = part.replace(/^[\d.、_ -]+|[\s、，,／&_+-]/gu, "");
    if (/截图|工程图|制作记录|生成记录/u.test(label)) return false;
    if (
      /^(?:(?:人物|角色|人设|人物设定|场景|道具)+)(?:图集|原图|素材库|素材|设定图|三视图|图片|图)?$/u.test(
        label,
      )
    )
      return true;
  }
  return false;
}

function normalizeTitleNumbers(text: string) {
  const digits = "零一二三四五六七八九";
  return normalizeCommercialPosterText(text).replace(
    /[零〇一二两三四五六七八九十百千万亿0-9]+/gu,
    (token) => {
      if (token.length === 1 && /[十百千万亿]/u.test(token)) return token;
      let total = 0,
        section = 0,
        number = 0;
      for (const ch of token) {
        const digit = ch === "两" ? 2 : ch === "〇" ? 0 : digits.indexOf(ch);
        if (digit >= 0 || /[0-9]/u.test(ch)) {
          number = number * 10 + (digit >= 0 ? digit : Number(ch));
          continue;
        }
        const unit = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 }[ch];
        if (!unit) return token;
        if (unit < 10000) section += (number || 1) * unit;
        else if (unit === 10000) {
          total += (section + number || 1) * unit;
          section = 0;
        } else {
          total = (total + section + number || 1) * unit;
          section = 0;
        }
        number = 0;
      }
      return String(total + section + number);
    },
  );
}

export function posterTextMatchesTitle(title: string, blocks: string[], corroborated = false) {
  const expected = normalizeTitleNumbers(title);
  if (!expected) return false;
  const lines = blocks.map(normalizeTitleNumbers).filter(Boolean);
  if (
    lines.some(
      (line) =>
        line.startsWith(expected) &&
        /^(?:第?\d+[季部集篇]|\d+|[上下]部)$/u.test(line.slice(expected.length)),
    )
  )
    return false;
  if (lines.some((line) => /^第[0-9]+[季部篇]$/u.test(line) && !expected.endsWith(line)))
    return false;
  // On posters a title can wrap around the artwork: OCR's top-to-bottom order
  // may differ from reading order. Place each complete OCR line on the title.
  const maxErrors = corroborated && expected.length >= 4 ? (expected.length >= 12 ? 2 : 1) : 0;
  const fits: { start: number; end: number; errors: number; line: number }[] = [];
  for (const [lineNumber, line] of lines.entries()) {
    // One-character title fragments are common in stacked lettering. Only
    // accept an exact character and never reuse a box for another position.
    if (line.length === 1 && expected.length > 1 && !/[\p{Script=Han}0-9]/u.test(line)) continue;
    for (let start = 0; start + line.length <= expected.length; start++) {
      let errors = 0,
        lastError = -2;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === expected[start + i]) continue;
        if (!/^[\p{Script=Han}]{2}$/u.test(line[i] + expected[start + i]) || i === lastError + 1) {
          errors = maxErrors + 1;
          break;
        }
        errors++;
        lastError = i;
      }
      if (errors <= maxErrors && (errors === 0 || line.length >= 4))
        fits.push({ start, end: start + line.length, errors, line: lineNumber });
    }
  }
  let remainingStates = 4096;
  function covers(offset: number, errors: number, used: Set<number>): boolean {
    if (offset === expected.length) return true;
    if (--remainingStates < 0) return false;
    for (const fit of fits) {
      if (fit.start > offset || fit.start < offset - 1 || fit.end <= offset || used.has(fit.line))
        continue;
      if (fit.errors + errors > maxErrors) continue;
      used.add(fit.line);
      const complete = covers(fit.end, errors + fit.errors, used);
      used.delete(fit.line);
      if (complete) return true;
    }
    return false;
  }
  if (covers(0, 0, new Set())) return true;
  if (!corroborated || expected.length < 5) return false;
  // A stylized middle character can be detected in its own box while the OCR
  // reads the surrounding letters as one line ("刀锋繁花" plus "遇").
  for (let offset = 1; offset < expected.length - 1; offset++) {
    if (lines.includes(expected[offset]) && lines.includes(expected.slice(0, offset) + expected.slice(offset + 1))) return true;
  }
  if (expected.length < 6) return false;
  // Decorative lettering may vanish in OCR. Require a long exact fragment and
  // independent evidence from the opposite end, as well as the source title.
  const prefix = Math.max(0, ...lines.filter(line => expected.startsWith(line)).map(line => line.length));
  const suffix = Math.max(0, ...lines.filter(line => expected.endsWith(line)).map(line => line.length));
  return prefix > 0 && suffix > 0 && Math.max(prefix, suffix) >= 4
    && prefix + suffix >= Math.ceil(expected.length * 2 / 3) && prefix + suffix <= expected.length;
}

function titleAgreesWithSource(title: string, file: string) {
  const expected = normalizeCommercialPosterText(title);
  const parts = file.split(/[\\/]/u).filter(Boolean);
  // Only a matching source filename or enclosing drama folder supports a fuzzy
  // reading. An outer target directory cannot vouch for a nested, different drama.
  for (const part of parts.reverse()) {
    const label = normalizeCommercialPosterText(part.replace(/\.[^.]+$/u, ""));
    if (/^(?:[a-f0-9]{32}|\d{1,3})$/iu.test(label)) continue;
    if (label.replace(/(?:视频号|成片|全集)$/u, "") === expected || label === expected) return true;
    if (
      label.startsWith(expected) &&
      /^(?:(?:封面|海报|横版|竖版|横图|竖图)|[0-9比x：:])+$/iu.test(label.slice(expected.length))
    )
      return true;
    if (
      !/^(?:[\d.、_-]*)(?:材料|封面图|封面及工程文件|工程文件和封面|简介和封面|上传文件|封面➕人物资产图|封面人物资产图|权属文件及海报|封面|海报|海报封面|横图|竖图|横版|竖版|素材|图片|cover|poster|[0-9比x]+)(?:[\d比x横竖版图]*)$/iu.test(
        label,
      )
    )
      return false;
  }
  return false;
}

function isNamedCover(file: string) {
  const parts = file.split(/[\\/]/u);
  const name = parts.pop() ?? "";
  if (/截图|截屏|工程|screenshot/iu.test(name)) return false;
  return (
    /封面|海报|poster|cover/iu.test(name) ||
    parts.some((part) => /^(?:[\d.、_ -]+)?(?:海报封面|封面|海报|posters?|covers?)$/iu.test(part))
  );
}

async function verifyPosterTitle(file: string, title: string, original: string, allowUnlettered = false) {
  const model = path.join(resourceDirectory(), "title-ocr");
  // Task names can carry an editorial note after the actual printed title.
  const displayTitle = title.replace(/[（(][^()（）]*(?:去重版|重制版)[）)]$/u, "").trim() || title;
  const corroborated = titleAgreesWithSource(displayTitle, original);
  const lines = new Set<string>();
  for (const mode of ["normal", "enhanced", "detail", "straightened"] as const) {
    for (const line of await readPosterTitleLines(file, model, mode)) lines.add(line.text);
    if (posterTextMatchesTitle(displayTitle, [...lines], corroborated)) return "match";
  }
  // A different drama named on both the poster and its source folder is
  // positive evidence. Do not promote it through the multiple-candidate rule.
  const blocks = [...lines];
  for (const part of original.split(/[\\/]/u).slice(0, -1).reverse()) {
    const sourceTitle = part.replace(/[-_\s]*(?:成片|视频号|全集)$/u, "");
    if (normalizeCommercialPosterText(sourceTitle).length >= 4
      && normalizeTitleNumbers(sourceTitle) !== normalizeTitleNumbers(displayTitle)
      && posterTextMatchesTitle(sourceTitle, blocks)) return "different-title";
  }
  if (allowUnlettered && !blocks.some(line => /[\p{L}\p{N}]/u.test(line))) return "match";
  return "unconfirmed";
}

export async function hasStoryboardEditorControls(image: VisualImage) {
  if (image.kind !== "other" || image.width <= image.height) return false;
  const lines = await readPosterTitleLines(image.file, path.join(resourceDirectory(), "title-ocr"), "normal");
  const text = lines.map(line => line.text.replace(/\s+/gu, "")).join("\n");
  const sceneNumbers = new Set(Array.from(text.matchAll(/第(\d{1,3})[节镜幕]/gu), match => match[1]));
  return sceneNumbers.size >= 3 && /时长[：:]?\d+(?:\.\d+)?秒/u.test(text);
}

export async function assessNamedPoster(file: string, title: string, root: string) {
  const original = (await readAiImageSource(file))?.netdiskPath ?? file;
  if (isRawMaterialPath(path.relative(root, file)) || isRawMaterialPath(original)) return undefined;
  const image = await classifyMaterialImage(file);
  if (image.kind === "jianying" || image.kind === "production") return undefined;
  const verdict = await verifyPosterTitle(file, title, original, image.kind === "other");
  if (verdict === "different-title") return undefined;
  return { image, verified: verdict === "match" };
}

export async function compareMaterialImages(files: string[], context?: MaterialVisionContext) {
  const images: VisualImage[] = [];
  const errors: { file: string; message: string }[] = [];
  for (const file of new Set(files)) {
    try {
      const image = await classifyMaterialImage(file);
      if (context) {
        const source = await readAiImageSource(file);
        const relative = path.relative(context.root, file);
        if (
          isRawMaterialPath(relative) ||
          (source?.netdiskPath && isRawMaterialPath(source.netdiskPath))
        ) {
          images.push({ ...image, kind: "other", exclusion: "raw-asset" });
          continue;
        }
        if (
          image.kind === "poster" ||
          (image.kind === "other" &&
            (isNamedCover(relative) || isNamedCover(source?.netdiskPath ?? "")))
        ) {
          const matches = await verifyPosterTitle(file, context.title, source?.netdiskPath ?? file);
          if (matches !== "match") {
            images.push({ ...image, kind: "other", exclusion: "unverified-title" });
            continue;
          }
          images.push({ ...image, kind: "poster" });
          continue;
        }
      }
      images.push(image);
    } catch (e) {
      errors.push({ file, message: e instanceof Error ? e.message : String(e) });
    }
  }
  return { images, errors, posters: selectVisualPosters(images) };
}
