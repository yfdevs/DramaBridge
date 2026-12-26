import { removeSubtitles } from "./index.js";

const videos = process.argv.slice(2);
if (!videos.length) {
  console.error("请传入一个或多个视频路径");
  process.exitCode = 1;
} else {
  const results = await removeSubtitles(videos);
  for (const result of results) console.log(JSON.stringify(result));
  if (results.some((result) => result.status === "failed")) process.exitCode = 1;
}
