import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import sharp from "sharp";

const maxBytes = 10 * 1024 * 1024;
function platformUrl(raw: string) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
      !/(^|\.)(pddpic|pddugc|pinduoduo)\.com$/i.test(url.hostname)) throw Error("不是有效的平台封面图片地址");
  return url;
}

async function imageBytes(raw: string) {
  let url = platformUrl(raw);
  const signal = AbortSignal.timeout(10_000);
  for (let redirect = 0; redirect <= 3; redirect++) {
    const response = await fetch(url, { redirect: "manual", signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = response.headers.get("location");
      await response.body?.cancel();
      if (!next) throw Error("平台封面图片重定向缺少地址");
      url = platformUrl(new URL(next, url).href);
      continue;
    }
    if (!response.ok || !response.body) throw Error(`读取平台封面失败（HTTP ${response.status}）`);
    if (Number(response.headers.get("content-length")) > maxBytes) {
      await response.body.cancel();
      throw Error("平台封面图片超过大小限制");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw Error("平台封面图片超过大小限制");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw Error("平台封面图片重定向次数过多");
}

// Storage receipts and permanent CDN addresses may differ for the same cover.
// Confirm identical bytes or decoded pixels; never accept a visual similarity score.
export async function identicalCoverPixels(a: Buffer, b: Buffer) {
  if (a.equals(b)) {
    const meta = await sharp(a, { limitInputPixels: 4_000_000 }).metadata();
    return !!meta.width && !!meta.height;
  }
  const [left, right] = await Promise.all([a, b].map(bytes => sharp(bytes, { limitInputPixels: 4_000_000 })
    .rotate().toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true })));
  return left.info.width === right.info.width && left.info.height === right.info.height && left.data.equals(right.data);
}

export async function confirmPlatformCover(target: string, observed: string, local: { file: string; sha: string }) {
  platformUrl(target);
  platformUrl(observed);
  if (target === observed) return true;
  const observedBytes = await imageBytes(observed);
  let uploaded: Buffer;
  try { uploaded = await imageBytes(target); }
  catch {
    // The temporary storage receipt can expire after the permanent CDN copy exists.
    uploaded = await readFile(local.file);
    if (uploaded.length > maxBytes || createHash("sha256").update(uploaded).digest("hex") !== local.sha)
      throw Error("上传回执已过期，本地封面版本无法验证");
  }
  return identicalCoverPixels(uploaded, observedBytes);
}
