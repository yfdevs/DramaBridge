import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prepareCroppedImageVariant } from "@dramabridge/media-assets";

// Reuse the cover of the exact failed topic before asking the shared
// downloader for a replacement poster. Never forward account cookies.
export async function prepareOriginalCover(
  root: string,
  raw?: string | null,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
) {
  signal?.throwIfAborted();
  if (!raw) return false;
  try {
    const url = new URL(raw);
    if (url.origin !== "https://uimg.pddugc.com" || url.username || url.password) return false;
    const timeout = AbortSignal.timeout(15_000);
    const response = await request(url, {
      credentials: "omit",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const limit = 8 * 1024 * 1024;
    if (
      !response.ok ||
      !response.body ||
      !/^image\/(?:jpeg|png|webp)\b/i.test(response.headers.get("content-type") ?? "") ||
      Number(response.headers.get("content-length")) > limit
    ) {
      await response.body?.cancel();
      return false;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        return false;
      }
      chunks.push(value);
    }
    if (!size) return false;
    const inputFile = join(root, "original-cover.jpg");
    await writeFile(inputFile, Buffer.concat(chunks), { flag: "wx" });
    await prepareCroppedImageVariant({
      inputFile,
      outputFile: join(root, "cover-3x4.jpg"),
      width: 900,
      height: 1200,
      jpegQuality: 92,
      maxFileBytes: 5 * 1024 * 1024,
    });
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}
