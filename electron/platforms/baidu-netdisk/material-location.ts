import { createHash } from "node:crypto";
import path from "node:path";

export const BAIDU_NETDISK_EXTERNAL_DIRECTORY = "__external_api_downloads__";

// Origin is supplied by the trusted desktop bridge, never by an HTTP body.
export function baiduDownloadMaterialRoot(globalRoot: string, shareText: string, requesterPlatform?: "youtube-drama") {
  if (requesterPlatform === "youtube-drama") return path.resolve(globalRoot);
  return path.join(globalRoot, BAIDU_NETDISK_EXTERNAL_DIRECTORY,
    createHash("sha256").update(shareText).digest("hex").slice(0, 16));
}
