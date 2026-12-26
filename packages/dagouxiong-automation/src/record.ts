import { spawn } from "node:child_process";
import { once } from "node:events";
import { rename, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright";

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
