import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { safeFileName } from "@dramabridge/file-utils";
import { join } from "node:path";
import {
  readVideoStreamMetadata,
  resolveFfprobeExecutablePath,
  resolveFfmpegExecutablePath,
} from "@dramabridge/media-assets";
import { downloadReviewVideo } from "../video-review/download.js";

const exec = promisify(execFile);
export async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
export function allowedVideoHop(next: URL, previous?: URL) {
  if (next.protocol !== "https:" || next.username || next.password) return false;
  if (!next.port && /(^|\.)(pddpic|pddugc)\.com$/i.test(next.hostname)) return true;
  if (!previous || !/(^|\.)(pddpic|pddugc)\.com$/i.test(previous.hostname)) return false;
  if (/^[a-z0-9-]+\.ourdvsssvip\.com$/i.test(next.hostname))
    return ["", "20443"].includes(next.port);
  // These HTTPS nodes rotate high ports per request. Accept only a direct
  // redirect from the platform, never an arbitrary URL or another CDN hop.
  if (
    previous.hostname !== "video4-x.pddpic.com" ||
    previous.protocol !== "https:" ||
    previous.port ||
    (next.port && Number(next.port) < 1024)
  )
    return false;
  return /^[a-z0-9-]+\.(?:jomoxc|v1d\.pkoplink)\.com$/i.test(next.hostname);
}

export async function downloadOriginal(
  resolveUrl: (refresh: boolean) => Promise<string | null | undefined>,
  file: string,
  duration: unknown,
) {
  const verify = async (path: string) => {
    const meta = await readVideoStreamMetadata(path);
    if (
      typeof duration === "number" &&
      duration > 0 &&
      Math.abs(meta.durationSeconds - duration / 1000) > 1
    )
      throw Error("原片时长不匹配");
  };
  if (
    await stat(file).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    })
  )
    return verify(file);
  const tmp = file + "." + randomUUID() + ".part";
  try {
    // A slow but progressing transfer must not consume the recovery budget in
    // the first attempt. Bound both inactivity and the whole download.
    const deadline = AbortSignal.timeout(20 * 60_000);
    let refresh = false;
    for (let attempt = 0; ; attempt++) {
      const raw = await resolveUrl(refresh);
      if (!raw) throw Error("未找到视频地址");
      const url = new URL(raw);
      if (!/^https?:$/.test(url.protocol)) throw Error("原片来源异常");
      url.protocol = "https:";
      if (!allowedVideoHop(url)) throw Error("原片来源异常");
      let previous: URL | undefined;
      let retryable = false;
      let received = 0;
      let total = 0;
      let resumes = 0;
      const idle = new AbortController();
      const signal = AbortSignal.any([deadline, idle.signal]);
      const watchdog = setTimeout(() => idle.abort(Error("视频下载 90 秒内未收到数据")), 90_000);
      watchdog.unref();
      try {
        await downloadReviewVideo(
          url.href,
          tmp,
          signal,
          async (input, init) => {
            const next = new URL(input instanceof Request ? input.url : input);
            if (!allowedVideoHop(next, previous)) {
              retryable = true;
              throw Error("视频跳转地址异常，已拒绝未识别的分发节点");
            }
            previous = next;
            const response = await fetch(next, { ...init, credentials: "omit" });
            refresh = [401, 403, 404, 410].includes(response.status);
            retryable = refresh || response.status === 408 || response.status >= 500;
            total = Number(response.headers.get("content-length")) || 0;
            watchdog.refresh();
            return response;
          },
          {
            progress: (bytes) => {
              received = bytes;
              watchdog.refresh();
            },
            // The last request already passed the redirect allowlist. A range
            // response may only come from that exact URL and cannot redirect.
            resume: (offset, validator) => {
              resumes++;
              if (!previous) throw Error("视频地址尚未确认");
              return fetch(previous, {
                signal,
                redirect: "manual",
                credentials: "omit",
                headers: { Range: "bytes=" + offset + "-", "If-Range": validator },
              });
            },
          },
        );
        break;
      } catch (error) {
        const interrupted = idle.signal.aborted || error instanceof TypeError;
        if (attempt >= 3 || deadline.aborted || (!retryable && !interrupted)) {
          if (interrupted || deadline.aborted) {
            const mb = (n: number) => (n / 1048576).toFixed(1);
            const size = total ? mb(received) + " / " + mb(total) : mb(received);
            const why = deadline.aborted
              ? "超过下载时限"
              : idle.signal.aborted
                ? "90 秒未收到数据"
                : "下载连接中断";
            throw Error(
              why +
                "，已尝试 " +
                (attempt + 1) +
                " 次。最后一次收到 " +
                size +
                " MiB，尝试续传 " +
                resumes +
                " 次。请稍后仅重试本集",
              { cause: error },
            );
          }
          throw error;
        }
        refresh ||= interrupted;
        await delay(400 * 2 ** attempt, undefined, { signal: deadline });
      } finally {
        clearTimeout(watchdog);
      }
    }
    await verify(tmp);
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}
export async function verifyEditStreams(file: string, signal?: AbortSignal) {
  const { stdout } = await exec(
    resolveFfprobeExecutablePath(),
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", file],
    { windowsHide: true, signal },
  );
  const data = JSON.parse(stdout);
  const video = data.streams.find((s: { codec_type: string }) => s.codec_type === "video");
  if (!video || !data.streams.some((s: { codec_type: string }) => s.codec_type === "audio"))
    throw Error("成片需同时包含画面和声音");
  const [n, d] = String(video.avg_frame_rate).split("/").map(Number);
  if (
    !(
      n / d >= 24 &&
      d > 0 &&
      Math.min(Number(video.duration), Number(data.format.duration)) > 30 &&
      Math.min(video.width, video.height) >= 1080 &&
      Math.max(video.width, video.height) >= 1920
    )
  )
    throw Error("成片需达到 1080p、24 帧，时长须超过 30 秒");
  const packets = await exec(
    resolveFfprobeExecutablePath(),
    [
      "-v",
      "error",
      "-select_streams",
      String(video.index),
      "-show_entries",
      "packet=size",
      "-of",
      "default=nw=1",
      file,
    ],
    { windowsHide: true, maxBuffer: 32 * 1024 * 1024, signal },
  );
  const bytes = packets.stdout
    .split(/\r?\n/)
    .reduce((sum, line) => sum + (line.startsWith("size=") ? Number(line.slice(5)) : 0), 0);
  if (!((bytes * 8) / Number(video.duration) >= 6000000))
    throw Error("成片视频平均码率不足 6 Mbps");
}

export async function inspectEdit(file: string) {
  await verifyEditStreams(file);
  return digest(file);
}

// FFmpeg atempo accepts a minimum factor of 0.5 per filter.
export function repairTiming(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) throw Error("没有可保留的有效剧情");
  const speed = Math.min(1, seconds / 30.6);
  const factors = [];
  let remaining = speed;
  while (remaining > 0 && remaining < 0.5) {
    factors.push(0.5);
    remaining *= 2;
  }
  if (!remaining) throw Error("保留区间无有效帧");
  factors.push(remaining);
  return { speed, audio: factors.map((value) => "atempo=" + value).join(",") };
}

export async function renderSegments(
  source: string,
  output: string,
  keep: [number, number][] | "all",
  signal?: AbortSignal,
) {
  const meta = await readVideoStreamMetadata(source, signal);
  const segments = keep === "all" ? [[0, meta.durationSeconds] as const] : keep;
  let last = 0,
    total = 0;
  const filters: string[] = [],
    pins: string[] = [];
  for (const [i, [a, b]] of segments.entries()) {
    if (a < last || a >= b || b > meta.durationSeconds + 0.01) throw Error("剪辑区间重叠或越界");
    last = b;
    total += b - a;
    filters.push(
      `[0:v:0]trim=start=${a}:end=${b},setpts=PTS-STARTPTS[v${i}]`,
      `[0:a:0]atrim=start=${a}:end=${b},asetpts=PTS-STARTPTS[a${i}]`,
    );
    pins.push(`[v${i}][a${i}]`);
  }
  const { speed, audio } = repairTiming(total);
  const ratio = Math.max(
    1,
    1080 / Math.min(meta.width, meta.height),
    1920 / Math.max(meta.width, meta.height),
  );
  const even = (v: number) => Math.ceil((v * ratio) / 2) * 2;
  filters.push(
    pins.join("") + `concat=n=${segments.length}:v=1:a=1[v][a]`,
    `[v]settb=AVTB,setpts=PTS/${speed},fps=30,scale=${even(meta.width)}:${even(meta.height)},setsar=1[outv]`,
    `[a]${audio}[outa]`,
  );
  // FFmpeg -n refuses to overwrite an existing edit. Keep partial exports for inspection.
  await exec(
    resolveFfmpegExecutablePath(),
    [
      "-v",
      "error",
      "-nostdin",
      "-n",
      "-i",
      source,
      "-filter_complex",
      filters.join(";"),
      "-map",
      "[outv]",
      "-map",
      "[outa]",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-b:v",
      "8M",
      "-minrate",
      "8M",
      "-maxrate",
      "8M",
      "-bufsize",
      "8M",
      "-x264-params",
      "nal-hrd=cbr",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-movflags",
      "+faststart",
      output,
    ],
    { windowsHide: true, signal },
  );
  const rendered = await readVideoStreamMetadata(output, signal);
  if (!(rendered.durationSeconds > 30)) throw Error("导出后视频未超过 30 秒，请核对实际保留帧数");
  return { speed, keptSeconds: total, durationSeconds: rendered.durationSeconds };
}

export function episodeFileName(title: string, position: number) {
  const drama = safeFileName(title, { maxLength: 72, fallback: "短剧" });
  return `${drama} - 第${position}集.mp4`;
}

async function exists(file: string) {
  return stat(file).then(
    () => true,
    (error) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    },
  );
}

export async function episodePaths(
  folder: string,
  title: string,
  position: number,
  previousSha?: string,
) {
  const name = episodeFileName(title, position);
  const suffix = previousSha ? "-" + previousSha.slice(0, 12) : "";
  async function resolveFile(kind: string) {
    const dir = join(folder, kind);
    const file = join(dir, name);
    const legacy = join(folder, kind + ".mp4");
    if (!(await exists(file)) && (await exists(legacy))) return legacy;
    await mkdir(dir, { recursive: true });
    return file;
  }
  return { source: await resolveFile("原片"), video: await resolveFile("成片" + suffix) };
}

export async function acceptedVideo(folder: string, title: string, position: number, sha: string) {
  const dir = join(folder, "已验收", sha);
  const target = join(dir, episodeFileName(title, position));
  if (!(await exists(target))) {
    const legacy = join(dir, `第${position}集.mp4`);
    if ((await digest(legacy)) !== sha) throw Error("成片已变更，请重新验收");
    await copyFile(legacy, target, constants.COPYFILE_EXCL).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  if ((await digest(target)) !== sha) throw Error("成片已变更，请重新验收");
  return target;
}

export async function stageEdit(folder: string, file: string, title: string, position: number) {
  const sha = await inspectEdit(file);
  const dir = join(folder, "已验收", sha);
  await mkdir(dir, { recursive: true });
  const target = join(dir, episodeFileName(title, position));
  if (file !== target)
    await copyFile(file, target, constants.COPYFILE_EXCL).catch((e) => {
      if (e.code !== "EEXIST") throw e;
    });
  if ((await digest(target)) !== sha) throw Error("复制期间成片变化，请重新选择");
  return { sha, file: target };
}
