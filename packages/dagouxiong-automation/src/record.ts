import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright";
import { installPointer } from "./pointer.js";
import { type planTour, PreviewError, tour } from "./studio.js";

export async function recordTour(
  page: Page, plan: ReturnType<typeof planTour>, ffmpeg: string, output: string,
  progress: (message: string) => void, signal?: AbortSignal,
) {
  const outputDir = path.dirname(output);
  const project = await page.locator("#projectSelect").inputValue();
  await mkdir(outputDir);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      const pointer = await installPointer(page);
      progress("后台录制资产和第 " + plan.episodes.map((e) => e.number).join("、") + " 集");
      try {
        await record(page, ffmpeg, output, () => tour(page, plan, pointer), signal);
        return;
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof PreviewError) || attempt > 0) throw error;
        // Discard the stalled recording. Reopen the existing project without
        // importing or submitting another paid generation request.
        progress(error.message + "，正在重新录制");
        const episode = plan.episodes.find(e => e.number === error.episode);
        if (episode?.backup) {
          episode.shot = episode.backup;
          episode.backup = undefined;
        }
        await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
        await page.locator("[data-episode]").first().waitFor();
        if (await page.locator("#projectSelect").inputValue() !== project)
          throw new Error("重新录制时工作台项目不匹配");
      }
    }
  } catch (error) {
    // Only remove an empty output directory created by this attempt.
    await rmdir(outputDir).catch(() => {});
    throw error;
  }
}

// Chromium pushes changed frames. Hold the last frame while the studio is still.
export async function record(
  page: Page,
  ffmpeg: string,
  output: string,
  tour: () => Promise<void>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const temp = output + ".partial.mp4";
  const fps = 60;
  const session = await page.context().newCDPSession(page);
  const encoder = spawn(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "image2pipe",
      "-framerate",
      String(fps),
      "-vcodec",
      "mjpeg",
      "-i",
      "pipe:0",
      "-an",
      "-vf",
      "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-pix_fmt",
      "yuv420p",
      "-crf",
      "18",
      "-movflags",
      "+faststart",
      "-n",
      temp,
    ],
    { windowsHide: true },
  );
  let error = "";
  encoder.stderr.on("data", (chunk) => {
    error = (error + chunk).slice(-800);
  });
  encoder.stdin.on("error", (e) => {
    error ||= e.message;
  });
  const closed = once(encoder, "close").then(
    ([code]) => code,
    (e) => {
      error = e.message;
      return -1;
    },
  );
  let stop = false;
  let latest: Buffer | undefined;
  session.on("Page.screencastFrame", ({ data, sessionId }) => {
    latest = Buffer.from(data, "base64");
    void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  const capture = async () => {
    const start = performance.now();
    let count = 0;
    while (!stop) {
      signal?.throwIfAborted();
      if (encoder.stdin.destroyed) throw new Error(error || "视频编码器已退出");
      if (!encoder.stdin.write(latest!)) await once(encoder.stdin, "drain");
      count++;
      const remaining = start + (count * 1000) / fps - performance.now();
      if (remaining > 0) await sleep(remaining);
    }
  };
  try {
    await session.send("Page.startScreencast", { format: "jpeg", quality: 90, everyNthFrame: 1 });
    const deadline = performance.now() + 8000;
    while (!latest) {
      signal?.throwIfAborted();
      if (performance.now() > deadline) throw new Error("工作台录屏未收到画面");
      await sleep(10);
    }
    const frames = capture();
    await Promise.race([tour(), frames]);
    stop = true;
    await frames;
    encoder.stdin.end();
    if ((await closed) !== 0) throw new Error("录屏编码失败 " + error);
    await rename(temp, output);
  } finally {
    stop = true;
    await session.send("Page.stopScreencast").catch(() => {});
    await session.detach().catch(() => {});
    encoder.stdin.destroy();
    if (encoder.exitCode === null) encoder.kill();
    await closed;
    await rm(temp, { force: true });
  }
}
