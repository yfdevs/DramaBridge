import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { ExternalDownloadTask } from "./external-downloads";

/** Completion records outlive cleanup; re-check usable source files, not just the row. */
export function downloadResultAvailable(task: ExternalDownloadTask): boolean {
  const result = task.result as { localPath?: string; episodeCount?: number } | undefined;
  if (!result?.localPath) return false;
  try {
    const root = result.localPath;
    if (!statSync(root).isDirectory()) return false;
    if (!task.request.downloadEpisodeVideos) return readdirSync(root).length > 0;
    const expected = task.request.episodeCount ?? result.episodeCount ?? 1;
    let found = 0;
    const pending = [root];
    while (pending.length) {
      for (const entry of readdirSync(pending.pop()!, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
        const file = path.join(entry.parentPath, entry.name);
        if (entry.isDirectory()) pending.push(file);
        else if (entry.isFile() && /\.(mp4|wmv|mov|avi|m4v)$/i.test(entry.name) && statSync(file).size > 0 && ++found >= expected) return true;
      }
    }
    return false;
  } catch { return false; }
}
