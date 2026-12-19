import { open, unlink } from "node:fs/promises";

export function validateReviewUrl(value: string) {
  const url = new URL(value.trim());
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("请填写不含账号密码的 HTTP(S) 视频链接");
  return url;
}

type Recovery = {
  progress: (received: number) => void;
  resume: (offset: number, validator: string) => Promise<Response>;
};

// A CDN may terminate a long response mid-body. Never splice two different
// versions or append a 200 response to a partially written file.
async function* readVideoBody(initial: Response, signal: AbortSignal, recovery?: Recovery) {
  const etag = initial.headers.get("etag");
  const modified = initial.headers.get("last-modified");
  const date = initial.headers.get("date");
  // Only use a date for If-Range if no ETag was supplied and the server date
  // makes the Last-Modified timestamp a strong validator (RFC 9110 §8.8.2.2).
  // Require a full minute of separation to tolerate clock skew.
  const useDate = etag === null && modified && date &&
    new Date(modified).toUTCString() === modified && Date.parse(date) - Date.parse(modified) >= 60_000;
  const validator = useDate ? modified : etag && /^"[\x21\x23-\x7e]*"$/.test(etag) ? etag : undefined;
  const expected = Number(initial.headers.get("content-length"));
  const encoding = initial.headers.get("content-encoding");
  const canResume = recovery && initial.status === 200 &&
    (!encoding || encoding === "identity") && Number.isSafeInteger(expected) && expected > 0;
  if (!canResume) {
    yield* initial.body!;
    return;
  }
  let response = initial;
  let offset = 0;
  let shortReads = 0;
  for (let attempt = 0; ; attempt++) {
    const start = offset;
    try {
      for await (const chunk of response.body!) {
        signal.throwIfAborted();
        offset += chunk.length;
        if (offset > expected) throw new TypeError("视频长度异常");
        yield chunk;
      }
      if (offset === expected) return;
      throw new TypeError("视频传输不完整");
    } catch (error) {
      // Repeated mid-stream resets can occur even as a large file advances.
      // Bound both negligible progress and the total number of range requests.
      shortReads = offset - start < 64 * 1024 ? shortReads + 1 : 0;
      if (
        !(error instanceof TypeError) || !recovery || !validator || signal.aborted ||
        offset <= start || offset >= expected || shortReads >= 3 || attempt >= 24
      )
        throw error;
    }
    response = await recovery.resume(offset, validator);
    const length = response.headers.get("content-length");
    if (response.status !== 206 || !response.body ||
        response.headers.get(useDate ? "last-modified" : "etag") !== validator ||
        (response.headers.get("content-encoding") || "identity") !== "identity" ||
        response.headers.get("content-range") !== "bytes " + offset + "-" + (expected - 1) + "/" + expected ||
        (length !== null && Number(length) !== expected - offset)) {
      await response.body?.cancel();
      throw new TypeError("未确认视频版本或续传位置，需重新下载");
    }
  }
}

export async function downloadReviewVideo(
  value: string,
  destination: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
  recovery?: Recovery,
) {
  let url = validateReviewUrl(value);
  for (let redirects = 0; redirects <= 5; redirects++) {
    const response = await fetcher(url, { signal, redirect: "manual" });
    if ([301,302,303,307,308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || redirects === 5) throw new Error("视频链接重定向过多或无效");
      url = validateReviewUrl(new URL(location, url).href); continue;
    }
    if (recovery && response.status === 206) {
      await response.body?.cancel();
      throw new TypeError("初始下载返回了部分视频");
    }
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`视频下载失败（HTTP ${response.status}），请检查链接是否过期`); }
    const maximum = 512 * 1024 * 1024;
    if (Number(response.headers.get("content-length")) > maximum) { await response.body.cancel(); throw new Error("视频超过 512MB，请分段分析"); }
    const file = await open(destination, "wx");
    let bytes = 0;
    try {
      for await (const chunk of readVideoBody(response, signal, recovery)) {
        signal.throwIfAborted(); bytes += chunk.length;
        recovery?.progress(bytes);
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
