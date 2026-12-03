import path from "node:path";
import { extractRandomVideoFrames, prepareCroppedImageVariant } from "@dramabridge/media-assets";
import {
  BAIDU_DRAMA_LANDSCAPE_COVER_SIZE,
  BAIDU_DRAMA_PORTRAIT_COVER_SIZE,
} from "../shared/resources.js";

const sizes = {
  portrait: BAIDU_DRAMA_PORTRAIT_COVER_SIZE,
  landscape: BAIDU_DRAMA_LANDSCAPE_COVER_SIZE,
};
type CoverKind = keyof typeof sizes;

export function createEpisodeCoverFileResolver(
  prepared: { files: string[]; uploadDir: string },
  fallback: Record<CoverKind, string>,
  onLog: (message: string) => void,
) {
  const videos = new Map<number, string>();
  for (const file of prepared.files) {
    const match = /-第(\d+)集$/.exec(path.parse(file).name);
    if (match) videos.set(Number(match[1]), file);
  }
  const frames = new Map<number, Promise<string>>();
  const covers = new Map<string, Promise<string>>();

  async function prepare(episodeNumber: number, kind: CoverKind) {
    const dir = path.join(prepared.uploadDir, "episode-covers", String(episodeNumber));
    try {
      const video = videos.get(episodeNumber);
      if (!video) throw new Error("未找到对应集号的视频文件");
      let frame = frames.get(episodeNumber);
      if (!frame) {
        frame = extractRandomVideoFrames({
          inputFile: video,
          outputDir: dir,
          count: 1,
          // Start of the extractor's safe window (10% in), past the opening fade.
          random: () => 0,
        }).then(({ files }) => files[0]);
        frames.set(episodeNumber, frame);
      }
      const cover = await prepareCroppedImageVariant({
        inputFile: await frame,
        outputFile: path.join(dir, `${kind}.jpg`),
        ...sizes[kind],
        maxFileBytes: 4_700_000,
      });
      return cover.file;
    } catch (error) {
      const orientation = kind === "portrait" ? "竖版" : "横版";
      onLog(`第${episodeNumber}集${orientation}视频帧封面生成失败，使用短剧${orientation}封面：${error instanceof Error ? error.message : String(error)}`);
      return fallback[kind];
    }
  }

  return (episodeNumber: number, kind: CoverKind): Promise<string> => {
    const key = `${episodeNumber}/${kind}`;
    let cover = covers.get(key);
    if (!cover) {
      cover = prepare(episodeNumber, kind);
      covers.set(key, cover);
    }
    return cover;
  };
}
