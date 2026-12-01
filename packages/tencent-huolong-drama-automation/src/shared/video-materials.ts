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
  // Reject incomplete/undersized source material before creating an album.
  // Re-encoding can meet the bitrate requirement, but cannot recover missing
  // duration or genuine resolution, so those require replacement source files.
  for (const episode of episodes) {
    const info = await readVideoStreamMetadata(episode.file);
    const short = Math.min(info.width, info.height);
    // Tencent also accepts alternate aspect ratios: the real 1080x1882
    // episodes above 6 Mbps were accepted, so do not force a 16:9 long edge.
    if (short < 1080 || info.durationSeconds < 30 || info.durationSeconds > 5400) {
      throw new Error(`TENCENT_HUOLONG_DRAMA_VIDEO_SPEC_INVALID: 第${episode.index}集 ${info.width}x${info.height}，${info.durationSeconds.toFixed(2)}秒；需要1080P以上、30秒至90分钟完整视频`);
    }
    log(options, `[tencent-huolong-drama] 第${episode.index}集视频规格：${info.width}x${info.height} ${info.videoBitrateKbps}kbps`);
  }
  return prepareEpisodeVideos({
    episodes,
    queue: new VideoTranscodeQueue({ concurrency: 2 }),
    cacheRootDir: path.join(options.assetDownloadDir, "compatible-videos"),
    replaceSource: false,
    policy: {
      maxFileBytes: 20_000_000_000, targetFileBytes: 19_000_000_000,
      minimumVideoBitrateKbps: 6000, targetVideoBitrateKbps: 6600,
      audioBitrateKbps: 128, threadsPerJob: 2, preset: "veryfast",
    },
    onLog: message => log(options, `[tencent-huolong-drama] ${message}`),
  });
}
