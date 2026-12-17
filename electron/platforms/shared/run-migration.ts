import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import path from "node:path";
import { accountProfilePaths, accountRunPaths, assetPaths, runPaths } from "@dramabridge/file-utils";

const prepared = new Set<string>();

/** Upgrade only app-owned locations. Never merge browser profiles or follow directory links. */
export function preparePlatformRunDirectory(platform: string, directory: string) {
  const root = path.resolve(directory);
  if (platform === "youtube-drama" || prepared.has(root) || path.basename(root) !== platform) return;
  const rootEntry = lstatSync(root, { throwIfNoEntry: false });
  if (!rootEntry || !rootEntry.isDirectory() || rootEntry.isSymbolicLink()) return;
  const paths = runPaths(root);
  const account = accountRunPaths(root);
  const info = (file: string) => lstatSync(file, { throwIfNoEntry: false });

  function inspect(file: string) {
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("运行目录超出平台范围");
    let cursor = root;
    for (const name of relative.split(path.sep)) {
      cursor = path.join(cursor, name);
      const entry = info(cursor);
      if (!entry) return undefined;
      if (entry.isSymbolicLink()) throw new Error(`运行目录包含链接，无法迁移：${cursor}`);
      if (cursor === file) return entry;
    }
  }

  function move(from: string, to: string, group = false) {
    const source = path.join(root, from);
    const entry = inspect(source);
    if (!entry) return;
    const destination = inspect(to);
    if (destination) {
      if (group && entry.isDirectory() && destination.isDirectory()) {
        // A previous upgrade may have stopped after moving only some accounts.
        for (const item of readdirSync(source)) move(path.join(from, item), path.join(to, item));
        if (!readdirSync(source).length) rmdirSync(source);
      } else {
        console.warn(`保留已有运行数据，跳过同名旧路径：${source} → ${to}`);
      }
      return;
    }
    mkdirSync(path.dirname(to), { recursive: true });
    renameSync(source, to);
  }

  function upgradeAssets(name: string) {
    const base = path.join(paths.assetsDir, name);
    const assets = assetPaths(base);
    const rename = (old: string, target: string) => move(path.join("assets", name, old), target, true);
    switch (platform) {
      case "baidu-drama":
        rename("ai-cover-cache", assets.generatedCovers);
        rename("poster-upload", assets.covers);
        break;
      case "kuaishou-drama":
        rename("ai-cover", assets.generatedCovers);
        rename("prepared-covers", assets.covers);
        rename("uploaded-covers", path.join(assets.downloads, "covers"));
        break;
      case "douyin-drama":
        rename("poster-upload", assets.covers);
        rename("role-photo-upload", path.join(base, "role-photos"));
        break;
      case "weibo-drama":
        for (const entry of readdirSync(base, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink() || !/^\d+$/.test(entry.name)) continue;
          const oldTask = path.join(base, entry.name);
          if (!["cover", "episode-1080p", "ownership"].some(dir => inspect(path.join(oldTask, dir))?.isDirectory())) continue;
          const task = path.join(assets.tasks, entry.name);
          rename(entry.name, task);
          const taskPaths = assetPaths(task);
          rename(path.join("tasks", entry.name, "cover"), taskPaths.covers);
          rename(path.join("tasks", entry.name, "ownership"), taskPaths.proofs);
          rename(path.join("tasks", entry.name, "episode-1080p"), taskPaths.transcodes);
        }
        break;
      case "iqiyi-drama":
        rename("ai-landscape-covers", assets.generatedCovers);
        rename("remote-assets", assets.downloads);
        rename("prepared", assets.tasks);
        break;
      case "qq-drama":
        rename("poster-upload/secondary", assets.generatedCovers);
        rename("poster-upload/primary", assets.covers);
        break;
      case "taobao-drama":
        rename("taobao-cover-source", path.join(assets.downloads, "covers"));
        break;
      case "tencent-huolong-drama":
        rename("工程图转码", path.join(base, "image-transcodes"));
        rename("compatible-videos", assets.transcodes);
        rename("fixed-assets", path.join(assets.downloads, "fixed"));
        rename("task-files", path.join(assets.downloads, "tasks"));
        break;
    }
  }

  switch (platform) {
    case "baidu-drama":
    case "douyin-drama":
    case "weibo-drama":
    case "kuaishou-drama":
    case "iqiyi-drama":
    case "qq-drama":
    case "taobao-drama":
    case "tencent-huolong-drama":
      if (inspect(paths.assetsDir)?.isDirectory()) {
        for (const entry of readdirSync(paths.assetsDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
          upgradeAssets(entry.name);
        }
      }
      break;
    case "wechat-drama":
    case "wechat-miniprogram-drama":
      move("auth/channels", paths.accountsDir, true);
      if (platform === "wechat-miniprogram-drama") {
        move("auth/baidu-direct-upload", accountProfilePaths(paths.servicesDir, "baidu-direct-upload").userDataDir);
        if (!inspect(path.join(paths.accountsDir, "catalog-mp4"))) {
          move("assets/catalog-mp4", path.join(account.assetDownloadDir, "catalog-mp4"));
        }
        move("production-proof-composites", path.join(paths.cacheDir, "production-proof-composites"));
        move("episode-vod-upload-report.json", path.join(paths.outputDir, "episode-vod-upload-report.json"));
      }
      move("remote-upload-assets", account.assetDownloadDir, true);
      move("media-cache", paths.cacheDir, true);
      break;
    case "meituan-drama":
      move("remote-upload-assets", paths.assetsDir, true);
      break;
    case "tiktok-drama":
      if ((inspect(path.join(root, "auth/chromium-profile")) || inspect(path.join(root, "auth/storage-state.json"))) &&
          (inspect(account.userDataDir) || inspect(account.credentialStatePath))) {
        console.warn("TikTok 已存在默认账号，旧浏览器及其登录凭据保持原位");
      } else {
        move("auth/chromium-profile", account.userDataDir);
        move("auth/storage-state.json", account.credentialStatePath);
      }
      move("scheme.local.json", path.join(paths.dataDir, "scheme.json"));
      move("tmp", paths.workDir, true);
      break;
    case "baidu-netdisk":
      move("media-cache", paths.cacheDir, true);
      break;
    case "pinduoduo-drama":
      move("repair-videos", path.join(paths.outputDir, "repair-videos"), true);
      // Existing report links are absolute, so leave script-ai-output in place.
      break;
    default:
      return;
  }
  prepared.add(root);
}
