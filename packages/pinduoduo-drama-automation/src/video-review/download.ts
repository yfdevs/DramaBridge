import { open, unlink } from "node:fs/promises";

export function validateReviewUrl(value: string) {
  const url = new URL(value.trim());
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("请填写不含账号密码的 HTTP(S) 视频链接");
  return url;
}

export async function downloadReviewVideo(value: string, destination: string, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  let url = validateReviewUrl(value);
  for (let redirects = 0; redirects <= 5; redirects++) {
    const response = await fetcher(url, { signal, redirect: "manual" });
    if ([301,302,303,307,308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || redirects === 5) throw new Error("视频链接重定向过多或无效");
      url = validateReviewUrl(new URL(location, url).href); continue;
    }
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`视频下载失败（HTTP ${response.status}），请检查链接是否过期`); }
    const maximum = 512 * 1024 * 1024;
    if (Number(response.headers.get("content-length")) > maximum) { await response.body.cancel(); throw new Error("视频超过 512MB，请分段分析"); }
    const file = await open(destination, "wx");
    let bytes = 0;
    try {
      for await (const chunk of response.body) {
        signal.throwIfAborted(); bytes += chunk.length;
        if (bytes > maximum) throw new Error("视频超过 512MB，请分段分析");
        await file.writeFile(chunk);
      }
      if (!bytes) throw new Error("视频下载结果为空");
      return bytes;
    } catch (error) { await file.close(); await unlink(destination).catch(() => {}); throw error; }
    finally { await file.close().catch(() => {}); }
  }
  throw new Error("无法下载视频");
}
