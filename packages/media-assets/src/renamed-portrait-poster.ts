import {
  buildRenamedPosterBatchPrompt,
  recognizePosterTitlesPrompt,
  renamedPortraitPosterPrompt,
  renamedPortraitPosterRecipe,
} from "@dramabridge/platform-prompts";
import type { DramaAiClient } from "@dramabridge/ai";
import { analyzeImagesAsJson } from "@dramabridge/ai";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

export { renamedPortraitPosterPrompt, renamedPortraitPosterRecipe };

export async function ensureRenamedPortraitPoster(options: {
  client: DramaAiClient;
  model: string;
  referenceFile: string;
  originalTitle: string;
  title: string;
  cacheDirectory: string;
  retryAttempts?: number;
  signal?: AbortSignal;
  onLog?: (message: string) => void;
  onlyCached?: boolean;
}) {
  options.signal?.throwIfAborted();
  if (!options.model.trim()) throw new Error("请先在全局配置设置 AI 图片模型");
  const reference = await readFile(options.referenceFile);
  const referenceDataUrl = `data:image/png;base64,${(await sharp(reference).rotate().png().toBuffer()).toString("base64")}`;
  const prompt = renamedPortraitPosterPrompt(options.originalTitle, options.title);
  const key = createHash("sha256")
    .update(reference)
    .update(JSON.stringify({ model: options.model, prompt, recipe: renamedPortraitPosterRecipe }))
    .digest("hex");
  const file = path.join(options.cacheDirectory, `${key}.png`);
  try {
    const cached = await readFile(file);
    const metadata = await sharp(cached).metadata();
    if (metadata.width === 1080 && metadata.height === 1920)
      return { file, data: cached, reused: true };
  } catch (error) {
    if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  if (options.onlyCached) throw new Error("[poster-cache-miss]");
  const attempts = 1 + Math.max(0, Math.min(10, Math.floor(options.retryAttempts ?? 2)));
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    options.signal?.throwIfAborted();
    options.onLog?.(`AI 生成竖屏海报「${options.title}」（${attempt}/${attempts}）`);
    try {
      const result = await options.client.generateImage({
        model: options.model,
        prompt,
        size: "1440x2560",
        watermark: false,
        referenceImages: [{ type: "data-url", dataUrl: referenceDataUrl, sourceFile: options.referenceFile }],
      });
      options.signal?.throwIfAborted();
      const image = Buffer.from(result.images[0]?.data ?? []);
      if (!image.length || image.equals(reference)) throw new Error("AI 未返回新的海报图片");
      const rotated = await sharp(image).rotate().toBuffer();
      const metadata = await sharp(rotated).metadata();
      if (!metadata.width || !metadata.height || metadata.width >= metadata.height)
        throw new Error("AI 海报必须为竖屏图片");
      // Contain preserves the complete replacement title, including long names.
      const data = await sharp(rotated)
        .resize(1080, 1920, { fit: "contain", background: "#151515" })
        .png()
        .toBuffer();
      options.signal?.throwIfAborted();
      await mkdir(options.cacheDirectory, { recursive: true });
      const temporary = file + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temporary, data);
        options.signal?.throwIfAborted();
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
      return { file, data, reused: false };
    } catch (error) {
      options.signal?.throwIfAborted();
      lastError = error;
    }
  }
  throw new Error(
    `AI 竖屏海报生成失败：${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/** Group generation is mapped by recognized title, never by provider output order. */
export async function ensureRenamedPortraitPosters(
  options: Omit<Parameters<typeof ensureRenamedPortraitPoster>[0], "title" | "onlyCached"> & {
    titles: string[];
    onProgress?: (completed: number, total: number) => void;
  },
) {
  const titles = [...new Set(options.titles)];
  if (!titles.length) return [];
  const results = new Map<string, Awaited<ReturnType<typeof ensureRenamedPortraitPoster>>>();
  for (const title of titles) {
    try { results.set(title, await ensureRenamedPortraitPoster({ ...options, title, onlyCached: true })); }
    catch (error) { if (!(error instanceof Error) || error.message !== "[poster-cache-miss]") throw error; }
  }
  options.onProgress?.(results.size, titles.length);
  const missing = titles.filter(title => !results.has(title));
  if (!missing.length) return titles.map(title => ({ title, ...results.get(title)! }));
  const reference = await readFile(options.referenceFile);
  const referenceDataUrl = `data:image/png;base64,${(await sharp(reference).rotate().png().toBuffer()).toString("base64")}`;
  for (let start = 0; start < missing.length; start += 14) {
    options.signal?.throwIfAborted();
    const batch = missing.slice(start, start + 14);
    if (batch.length > 1) {
      try {
        options.onLog?.(`AI 批量生成${batch.length}个剧名版本封面`);
        const generated = await options.client.generateImage({
          model: options.model, count: batch.length, size: "1440x2560", watermark: false,
          referenceImages: [{ type: "data-url", dataUrl: referenceDataUrl, sourceFile: options.referenceFile }],
          prompt: buildRenamedPosterBatchPrompt(options.originalTitle, batch),
        });
        options.signal?.throwIfAborted();
        if (!generated.images.length || generated.images.length > batch.length) throw new Error("组图返回数量异常");
        const recognized = await analyzeImagesAsJson(options.client, {
          images: generated.images.map(image => ({ type: "data-url" as const, dataUrl: `data:${image.mimeType};base64,${Buffer.from(image.data).toString("base64")}` })),
          prompt: recognizePosterTitlesPrompt,
          temperature: 0,
        });
        const mappings = recognized.data.images;
        if (!Array.isArray(mappings)) throw new Error("无法确认组图剧名对应关系");
        for (const title of batch) {
          const matches = mappings.filter(row => row && typeof row === "object" && row.title === title && row.singlePoster === true);
          if (matches.length !== 1) continue;
          const index = matches[0].index;
          if (!Number.isInteger(index) || index < 1 || index > generated.images.length
            || mappings.filter(row => row && typeof row === "object" && row.index === index).length !== 1) continue;
          const image = generated.images[index - 1];
          if (generated.images.filter(candidate => Buffer.from(candidate.data).equals(Buffer.from(image.data))).length !== 1) continue;
          // Reuse the same validation and per-title cache keys as single generation.
          try {
            const client: DramaAiClient = {
              generateImage: async () => ({ ...generated, images: [image] }),
              analyzeImages: options.client.analyzeImages.bind(options.client),
              generateText: options.client.generateText.bind(options.client),
            };
            results.set(title, await ensureRenamedPortraitPoster({ ...options, title, client, retryAttempts: 0 }));
            options.onProgress?.(results.size, titles.length);
          } catch (error) { options.signal?.throwIfAborted(); options.onLog?.(`批量封面「${title}」校验未通过，将单独补齐`); }
        }
      } catch (error) {
        options.signal?.throwIfAborted();
        options.onLog?.(`批量生成不可用或校验未通过，仅补齐缺失版本：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Unsupported providers and short/invalid groups only regenerate missing titles.
    const pending = batch.filter(title => !results.has(title));
    let next = 0;
    const workers = Array.from({ length: Math.min(2, pending.length) }, async () => {
      while (next < pending.length) {
        const title = pending[next++];
        results.set(title, await ensureRenamedPortraitPoster({ ...options, title }));
        options.onProgress?.(results.size, titles.length);
      }
    });
    const settled = await Promise.allSettled(workers);
    for (const result of settled) if (result.status === "rejected") throw result.reason;
  }
  return titles.map(title => ({ title, ...results.get(title)! }));
}
