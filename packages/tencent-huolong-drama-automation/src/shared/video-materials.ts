import { assetPaths } from "@dramabridge/file-utils";
import path from "node:path";
import {
  findLocalEpisodeVideos,
  prepareEpisodeVideos,
  readVideoStreamMetadata,
  VideoTranscodeQueue,
} from "@dramabridge/media-assets";
import { log } from "./logger.js";
import type { ClaimedTencentHuolongDramaTask, TencentHuolongRuntimeOptions } from "./types.js";
import { materialRoot } from "./local-materials.js";

export async function createTencentHuolongEpisodePipeline(
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
) {
  if (!options.assetDownloadDir) throw new Error("TENCENT_HUOLONG_DRAMA_ASSET_DIR_REQUIRED");
  const cacheRootDir = assetPaths(options.assetDownloadDir).transcodes;
  const episodes = await findLocalEpisodeVideos({
    localEpisodeVideoRoot: materialRoot(options), resourceName: task.originalTitle,
  });
  const invalidEpisodes: string[] = [];
  for (const episode of episodes) {
    const info = await readVideoStreamMetadata(episode.file, AbortSignal.timeout(30_000)).catch(cause => {
      throw new Error(`TENCENT_HUOLONG_DRAMA_VIDEO_PROBE_FAILED: 第${episode.index}集无法读取视频规格（最多等待30秒）：${path.basename(episode.file)}；${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    });
    if (info.durationSeconds < 30 || info.durationSeconds > 5400) {
      invalidEpisodes.push(`第${episode.index}集 ${info.durationSeconds.toFixed(2)}秒（需要30秒至90分钟）`);
    }
    log(options, `[tencent-huolong-drama] 第${episode.index}集视频规格：${info.width}x${info.height} ${info.videoBitrateKbps}kbps`);
  }
  if (invalidEpisodes.length) {
    throw new Error(`TENCENT_HUOLONG_DRAMA_VIDEO_SPEC_INVALID: ${invalidEpisodes.join("；")}。请替换以上集数的原片后重试。`);
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error(
    "TENCENT_HUOLONG_DRAMA_VIDEO_PROCESSING_TIMEOUT: 视频处理超过时限，已停止本次处理",
  )), Math.max(1, options.videoProcessingTimeoutMinutes ?? 120) * 60_000);
  timeout.unref();
  const queue = new VideoTranscodeQueue({ concurrency: 2 });
  const ready = new Set<number>();
  // Use a bounded queue, exposing each result independently so uploading
  // the first ready batch does not wait for the final episode's conversion.
  const jobs = episodes.map((episode, index) => prepareEpisodeVideos({
    episodes: [episode],
    queue,
    signal: controller.signal,
    cacheRootDir,
    replaceSource: false,
    policy: {
      maxFileBytes: 20_000_000_000, targetFileBytes: 19_000_000_000,
      minimumShortEdge: 1080, minimumVideoBitrateKbps: 6000, targetVideoBitrateKbps: 6600,
      audioBitrateKbps: 128, threadsPerJob: 2, preset: "veryfast",
    },
    onLog: message => log(options, `[tencent-huolong-drama] ${message}`),
  }).then(result => { ready.add(index); return result[0]!; }));
  // A later episode may fail while the current batch is uploading. Observe all
  // failures immediately and keep them available to the requesting batch.
  for (const job of jobs) void job.catch(() => undefined);
  return {
    count: jobs.length,
    firstEpisodeFile: episodes.find(episode => episode.index === 1)?.file,
    nextBatchEnd(start: number, maximumEnd: number) {
      // Always start with a small selection: Tencent checks files before any
      // row appears, so a large first selection can look completely stuck.
      if (start === 0) maximumEnd = Math.min(maximumEnd, 6);
      let end = start;
      while (end < maximumEnd && ready.has(end)) end++;
      return end > start ? end : Math.min(maximumEnd, start + 6);
    },
    async batch(start: number, end: number) {
      return Promise.all(jobs.slice(start, end));
    },
    async dispose() {
      clearTimeout(timeout);
      controller.abort();
      await Promise.allSettled(jobs);
    },
  };
}

export async function prepareTencentHuolongEpisodeVideos(
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
) {
  const pipeline = await createTencentHuolongEpisodePipeline(task, options);
  try {
    return await pipeline.batch(0, pipeline.count);
  } finally {
    await pipeline.dispose();
  }
}
