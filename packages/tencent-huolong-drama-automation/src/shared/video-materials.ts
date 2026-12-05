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

export async function prepareTencentHuolongEpisodeVideos(
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
) {
  if (!options.assetDownloadDir) throw new Error("TENCENT_HUOLONG_DRAMA_ASSET_DIR_REQUIRED");
  const episodes = await findLocalEpisodeVideos({
    localEpisodeVideoRoot: materialRoot(options), resourceName: task.originalTitle,
  });
  const invalidEpisodes: string[] = [];
  for (const episode of episodes) {
    const info = await readVideoStreamMetadata(episode.file);
    if (info.durationSeconds < 30 || info.durationSeconds > 5400) {
      invalidEpisodes.push(`第${episode.index}集 ${info.durationSeconds.toFixed(2)}秒（需要30秒至90分钟）`);
    }
    log(options, `[tencent-huolong-drama] 第${episode.index}集视频规格：${info.width}x${info.height} ${info.videoBitrateKbps}kbps`);
  }
  if (invalidEpisodes.length) {
    throw new Error(`TENCENT_HUOLONG_DRAMA_VIDEO_SPEC_INVALID: ${invalidEpisodes.join("；")}。请替换以上集数的原片后重试。`);
  }
  return prepareEpisodeVideos({
    episodes,
    queue: new VideoTranscodeQueue({ concurrency: 2 }),
    cacheRootDir: path.join(options.assetDownloadDir, "compatible-videos"),
    replaceSource: false,
    policy: {
      maxFileBytes: 20_000_000_000, targetFileBytes: 19_000_000_000,
      minimumShortEdge: 1080, minimumVideoBitrateKbps: 6000, targetVideoBitrateKbps: 6600,
      audioBitrateKbps: 128, threadsPerJob: 2, preset: "veryfast",
    },
    onLog: message => log(options, `[tencent-huolong-drama] ${message}`),
  });
}
