import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { ExternalDownloadTask } from "./external-downloads";

/** Completion records outlive cleanup; re-check usable source files, not just the row. */
export function downloadResultAvailable(task: ExternalDownloadTask): boolean {
  const result = task.result as { localPath?: string; episodeCount?: number } | undefined;
  if (!result?.localPath) return false;
  try {
    const root = result.localPath;
    const expected = task.request.episodeCount ?? result.episodeCount ?? 1;
    const video = /\.(mp4|wmv|mov|avi|m4v|mkv)$/i;
    const info = statSync(root);
    if (!info.isDirectory()) {
      return task.request.downloadEpisodeVideos && expected === 1 && info.isFile() && video.test(root) && info.size > 0;
    }
    if (!task.request.downloadEpisodeVideos) return readdirSync(root).length > 0;
    let found = 0;
    const pending = [root];
    while (pending.length) {
      for (const entry of readdirSync(pending.pop()!, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
        const file = path.join(entry.parentPath, entry.name);
        if (entry.isDirectory()) pending.push(file);
        else if (entry.isFile() && video.test(entry.name) && statSync(file).size > 0 && ++found >= expected) return true;
      }
    }
    return false;
  } catch { return false; }
}
