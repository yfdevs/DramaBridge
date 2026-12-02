import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { InferenceSession } from "onnxruntime-node";

type Region = { left: number; top: number; width: number; height: number };
const detectorMean = [0.485, 0.456, 0.406];
const detectorDeviation = [0.229, 0.224, 0.225];

function inputPlanes(rgb: Buffer, detection: boolean) {
  const area = rgb.length / 3;
  const data = new Float32Array(rgb.length);
  for (let c = 0; c < 3; c++) {
    const mean = detection ? detectorMean[c] : 0.5;
    const deviation = detection ? detectorDeviation[c] : 0.5;
    for (let i = 0; i < area; i++)
      data[c * area + i] = (rgb[3 * i + 2 - c] / 255 - mean) / deviation;
  }
  return data;
}

// DB shrinks each line to its core. Recover a padded crop from each connected core.
function lineRegions(map: Float32Array, width: number, height: number) {
  const seen = new Uint8Array(map.length);
  const queue = new Int32Array(map.length);
  const regions: Region[] = [];
  for (let i = 0; i < map.length; i++) {
    if (seen[i] || map[i] <= 0.3) continue;
    let head = 0,
      tail = 1,
      x0 = width,
      x1 = 0,
      y0 = height,
      y1 = 0,
      sum = 0;
    queue[0] = i;
    seen[i] = 1;
    while (head < tail) {
      const j = queue[head++],
        x = j % width,
        y = Math.floor(j / width);
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
      sum += map[j];
      for (const offset of [-width, width, -1, 1]) {
        const n = j + offset;
        if (n < 0 || n >= map.length || seen[n] || map[n] <= 0.3) continue;
        if ((offset === -1 && x === 0) || (offset === 1 && x === width - 1)) continue;
        seen[n] = 1;
        queue[tail++] = n;
      }
    }
    const w = x1 - x0 + 1,
      h = y1 - y0 + 1;
    if (Math.min(w, h) < 3 || sum / tail < 0.5) continue;
    const pad = Math.ceil((1.5 * w * h) / (2 * (w + h)));
    const left = Math.max(0, x0 - pad),
      top = Math.max(0, y0 - pad);
    regions.push({
      left,
      top,
      width: Math.min(width, x1 + pad + 1) - left,
      height: Math.min(height, y1 + pad + 1) - top,
    });
  }
  return regions
    .sort((a, b) => b.width * b.height - a.width * a.height)
    .slice(0, 32)
    .sort((a, b) => a.top - b.top || a.left - b.left);
}

type ReadingMode = "normal" | "enhanced" | "detail" | "straightened";

async function loadReader(root: string) {
  const { InferenceSession, Tensor } = await import("onnxruntime-node");
  const options: InferenceSession.SessionOptions = {
    intraOpNumThreads: 4,
    interOpNumThreads: 1,
    logSeverityLevel: 3,
  };
  const [det, rec, dictionary] = await Promise.all([
    InferenceSession.create(path.join(root, "det.onnx"), options),
    InferenceSession.create(path.join(root, "rec.onnx"), options),
    readFile(path.join(root, "characters.json"), "utf8"),
  ]);
  const chars = ["", ...(JSON.parse(dictionary) as string[]), " "];
  let detailReader: Promise<InferenceSession> | undefined;
  return async (file: string, mode: ReadingMode) => {
    const enhanced = mode === "enhanced";
    const size = mode === "detail" ? 736 : enhanced ? 640 : 960;
    const recognizer =
      mode === "detail" || mode === "straightened"
        ? await (detailReader ??= InferenceSession.create(
            path.join(root, "detail.onnx"),
            options,
          ).catch((error) => {
            detailReader = undefined;
            throw error;
          }))
        : rec;
    // Title baselines frequently rise toward the right. Rotate the normalized
    // frame clockwise before detecting horizontal lines on the final retry.
    const source =
      mode === "straightened"
        ? sharp(
            await sharp(file)
              .rotate()
              .resize({ width: 1000, height: 1000, fit: "inside" })
              .png()
              .toBuffer(),
          ).rotate(9, { background: "#fff" })
        : sharp(file).rotate();
    const frame = source
      .flatten({ background: "#fff" })
      .removeAlpha()
      .toColourspace("srgb")
      .resize(size, size, { fit: "inside" });
    if (enhanced) frame.normalise().sharpen();
    const image = await frame.raw().toBuffer({ resolveWithObject: true });
    const w = Math.max(32, Math.round(image.info.width / 32) * 32),
      h = Math.max(32, Math.round(image.info.height / 32) * 32);
    const pixels = await sharp(image.data, { raw: image.info })
      .resize(w, h, { fit: "fill" })
      .raw()
      .toBuffer();
    const feed = new Tensor("float32", inputPlanes(pixels, true), [1, 3, h, w]);
    const heat = (await det.run({ [det.inputNames[0]]: feed }))[det.outputNames[0]];
    if (heat.dims[heat.dims.length - 1] !== w || heat.dims[heat.dims.length - 2] !== h)
      throw new Error("封面文字检测尺寸异常");
    const regions = lineRegions(heat.data as Float32Array, w, h);
    const texts: PosterTextLine[] = [];
    for (const region of regions) {
      const crop = sharp(pixels, { raw: { width: w, height: h, channels: 3 } }).extract(region);
      const line = await crop.raw().toBuffer({ resolveWithObject: true });
      const recWidth = Math.max(8, Math.min(960, Math.ceil((48 * region.width) / region.height)));
      const data = await sharp(line.data, { raw: line.info })
        .resize(recWidth, 48, { fit: "fill" })
        .raw()
        .toBuffer();
      const input = new Tensor("float32", inputPlanes(data, false), [1, 3, 48, recWidth]);
      const out = (await recognizer.run({ [recognizer.inputNames[0]]: input }))[
        recognizer.outputNames[0]
      ];
      const scores = out.data as Float32Array,
        count = out.dims[out.dims.length - 1];
      let text = "",
        previous = -1;
      for (let t = 0; t < scores.length; t += count) {
        let top = 0;
        for (let k = 1; k < count; k++) if (scores[t + k] > scores[t + top]) top = k;
        if (top && top !== previous) text += chars[top] ?? "";
        previous = top;
      }
      if (text) texts.push({ ...region, text });
    }
    return texts;
  };
}

let reader: ReturnType<typeof loadReader> | undefined;
export type PosterTextLine = Region & { text: string };
const cache = new Map<string, Promise<PosterTextLine[]>>();
export async function readPosterTitleLines(
  file: string,
  root: string,
  mode: ReadingMode = "normal",
) {
  const info = await stat(file);
  const key = JSON.stringify([root, file, info.size, info.mtimeMs, mode]);
  const hit = cache.get(key);
  if (hit) return hit;
  reader ??= loadReader(root).catch((error) => {
    reader = undefined;
    throw error;
  });
  const job = reader
    .then((run) => run(file, mode))
    .catch((error) => {
      cache.delete(key);
      throw error;
    });
  cache.set(key, job);
  if (cache.size > 512) cache.delete(cache.keys().next().value!);
  return job;
}
