import { open } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import sharp from "sharp";

export type ImageGenerationEvidence = {
  /** Evidence strength, not a calibrated probability that the pixels are AI. */
  score: number;
  generators: string[];
  screenshot: boolean;
};

const metadataLimit = 1_048_576;

function pngText(type: string, bytes: Buffer): string {
  const zero = bytes.indexOf(0);
  if (zero < 0) return "";
  const keyword = bytes.subarray(0, zero).toString("utf8");
  try {
    if (type === "tEXt") return `${keyword}\n${bytes.subarray(zero + 1).toString("utf8")}`;
    if (type === "zTXt" && bytes[zero + 1] === 0)
      return `${keyword}\n${inflateSync(bytes.subarray(zero + 2), { maxOutputLength: metadataLimit }).toString("utf8")}`;
    if (type === "iTXt") {
      const compressed = bytes[zero + 1];
      if ((compressed !== 0 && compressed !== 1) || bytes[zero + 2] !== 0) return "";
      const languageEnd = bytes.indexOf(0, zero + 3);
      const translatedEnd = bytes.indexOf(0, languageEnd + 1);
      if (languageEnd < 0 || translatedEnd < 0) return "";
      const text = bytes.subarray(translatedEnd + 1);
      return `${keyword}\n${(compressed ? inflateSync(text, { maxOutputLength: metadataLimit }) : text).toString("utf8")}`;
    }
  } catch { /* Broken or excessive optional metadata is not generation evidence. */ }
  return "";
}

/** Read PNG text chunks only; never search compressed pixel bytes for keywords. */
async function readPngText(file: string): Promise<string[]> {
  const handle = await open(file, "r");
  try {
    const header = Buffer.alloc(8);
    await handle.read(header, 0, 8, 0);
    if (!header.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return [];
    const size = (await handle.stat()).size;
    const texts: string[] = [];
    let offset = 8, budget = metadataLimit;
    for (let count = 0; count < 4096 && offset + 12 <= size && budget > 0; count++) {
      const chunk = Buffer.alloc(8);
      await handle.read(chunk, 0, 8, offset);
      const length = chunk.readUInt32BE(0), type = chunk.toString("ascii", 4, 8);
      if (offset + length + 12 > size || type === "IEND") break;
      if (["tEXt", "iTXt", "zTXt"].includes(type) && length <= budget) {
        const data = Buffer.alloc(length);
        await handle.read(data, 0, length, offset + 8);
        const text = pngText(type, data).slice(0, budget);
        texts.push(text);
        budget -= Math.max(length, Buffer.byteLength(text));
      }
      offset += length + 12;
    }
    return texts;
  } finally { await handle.close(); }
}

export function classifyImageGenerationMetadata(text: string): ImageGenerationEvidence {
  const generators: string[] = [];
  if (/trainedAlgorithmicMedia|compositeWithTrainedAlgorithmicMedia|compositeSynthetic/iu.test(text)) generators.push("IPTC AI source");
  if (/(?:"class_type"\s*:\s*"(?:KSampler|CheckpointLoader|CLIPTextEncode))|(?:Steps:\s*\d+[^\n]*Sampler:)/iu.test(text)) generators.push("diffusion workflow");
  if (/stable[ _-]diffusion|comfyui|automatic1111/iu.test(text)) generators.push("diffusion generator");
  if (/dall[·. -]?e|chatgpt|openai/iu.test(text)) generators.push("OpenAI");
  if (/midjourney/iu.test(text)) generators.push("Midjourney");
  if (/google[ _-]imagen|gemini|made with google ai/iu.test(text)) generators.push("Google AI");
  if (/seedream|dreamina|即梦|豆包|adobe firefly|novelai|flux\.1/iu.test(text)) generators.push("AI generator");
  const screenshot = /snipping[ _-]?tool|snipaste|greenshot|sharex|screencapture|截图工具/iu.test(text);
  return { score: screenshot ? 0 : generators.length ? 90 : 0, generators, screenshot };
}

export async function inspectImageGeneration(file: string): Promise<ImageGenerationEvidence> {
  const metadata = await sharp(file, { failOn: "error" }).metadata();
  const texts = await readPngText(file);
  for (const buffer of [metadata.exif, metadata.xmp, metadata.iptc]) {
    if (buffer) texts.push(buffer.subarray(0, metadataLimit).toString("utf8"));
  }
  for (const comment of metadata.comments ?? []) texts.push(`${comment.keyword}\n${comment.text}`);
  return classifyImageGenerationMetadata(texts.join("\n").slice(0, metadataLimit));
}
