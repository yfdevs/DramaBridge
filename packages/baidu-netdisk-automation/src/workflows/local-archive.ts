import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  BaiduNetdiskShareDownloadOptions,
  BaiduNetdiskShareDownloadResult,
  ShareInfo,
} from "../domain/types.js";
import type {
  submitNativeDownloadTask,
  controlBaiduNetdiskDownloadTask,
} from "./download-baidu-folder.js";
import { log } from "../infrastructure/logging.js";

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, mkdtemp, open, rm, statfs } from "node:fs/promises";
import path from "node:path";
import { matchBaiduEpisodeIndex } from "./episode-index.js";

const tar =
  process.platform === "win32"
    ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
    : "/usr/bin/tar";

function decode(bytes: Buffer) {
  try {
    return new TextDecoder("utf8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030").decode(bytes);
  }
}

// bsdtar uses libarchive. Never let archive paths, links or permissions reach the filesystem.
// Read all regular files in one pass so solid RAR/7z archives need only one decompression.
export async function extractLocalEpisodes(
  file: string,
  root: string,
  expected?: number,
  signal?: AbortSignal,
  progress?: (done: number, total: number) => void,
) {
  const info = await lstat(file);
  if (!info.isFile()) throw Error("本地压缩包无效");
  const { stdout } = await promisify(execFile)(tar, ["-tvf", file], {
    encoding: "buffer",
    windowsHide: true,
    signal,
    maxBuffer: 8 * 1024 * 1024,
    timeout: 120000,
  });
  const rows = decode(stdout).split(/\r?\n/).filter(Boolean);
  if (rows.length > 30000) throw Error("压缩包文件过多");
  const indices = new Set<number>();
  let total = 0;
  const entries = rows.map((row) => {
    const match = /^([-d])\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(row);
    if (!match) throw Error("压缩包含链接或无法识别的目录记录");
    const [, kind, length, relative] = match;
    const size = Number(length);
    total += size;
    if (!Number.isSafeInteger(total) || (kind === "d" && size)) throw Error("压缩包大小异常");
    const name = path.win32.basename(relative);
    const ext = path.extname(name).toLowerCase();
    if (kind === "d" || !/^\.(mp4|mov|mkv|m4v|avi|webm|ts|flv)$/.test(ext) || name.startsWith("._"))
      return { size };
    const index = matchBaiduEpisodeIndex(name);
    if (!size || !index || index > 10000 || indices.has(index))
      throw Error("视频集号无法确认、重复或文件为空：" + name);
    indices.add(index);
    return { size, output: String(index) + ext };
  });
  if (
    !indices.size ||
    Math.max(...indices) !== indices.size ||
    (expected && expected !== indices.size)
  )
    throw Error("本地压缩包视频缺集或集数不匹配，识别到 " + indices.size + " 集");
  const disk = await statfs(root);
  if (total > Math.min(info.size * 100 + 1024 ** 3, disk.bavail * disk.bsize - 512 * 1024 ** 2))
    throw Error("本地解压空间不足或展开体积异常");
  const folder = await mkdtemp(path.join(root, "episodes-"));
  try {
    const child = spawn(tar, ["-xOf", file], {
      signal,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const done = new Promise<boolean>((resolve) => {
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
    child.stderr.resume();
    const stream = child.stdout[Symbol.asyncIterator]();
    let last = 0,
      written = 0;
    let buffer: Uint8Array = Buffer.alloc(0);
    try {
      for (const entry of entries) {
        const out = entry.output ? await open(path.join(folder, entry.output), "wx") : undefined;
        try {
          let left = entry.size;
          while (left) {
            if (!buffer.length) {
              const next = await stream.next();
              if (next.done) throw Error("压缩包不完整或需要密码");
              buffer = next.value;
            }
            const n = Math.min(left, buffer.length);
            if (out) await out.writeFile(buffer.subarray(0, n));
            buffer = buffer.subarray(n);
            left -= n;
            written += n;
            if (Date.now() - last > 2000) {
              progress?.(written, total);
              last = Date.now();
            }
          }
        } finally {
          await out?.close();
        }
      }
      if (buffer.length || !(await stream.next()).done || !(await done))
        throw Error("解压校验失败，请检查密码、分卷或压缩包完整性");
    } finally {
      if (child.exitCode === null) child.kill();
      await done;
    }
    return { localPath: folder, inferredEpisodeCount: indices.size };
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}
export type ArchiveSource = {
  targetName: string;
  savedPath: string;
  fsId: string | number;
  size: number;
};
export class LocalArchiveRequired extends Error {
  constructor(
    readonly source: ArchiveSource,
    readonly share: ShareInfo,
  ) {
    super("百度云解压失败，改为本地解压");
  }
}
export async function submitArchive(
  { source, share }: LocalArchiveRequired,
  options: BaiduNetdiskShareDownloadOptions,
  submit: typeof submitNativeDownloadTask,
  control: typeof controlBaiduNetdiskDownloadTask,
  inspect?: typeof import("./download-baidu-folder.js").getBaiduNetdiskDownloadTaskStatus,
): Promise<BaiduNetdiskShareDownloadResult> {
  const { targetName, savedPath, size, fsId } = source;
  if (
    !options.downloadDir ||
    !options.localArchiveTimeoutMs ||
    !fsId ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    !savedPath.startsWith("/DramaBridge云解压/") ||
    path.posix.basename(savedPath) !== targetName ||
    /[<>:"/\\|?*]/.test(targetName) ||
    !/[.](rar|zip|7z)$/i.test(targetName)
  )
    throw Error("原压缩包路径或大小无效，停止下载");
  const root = path.join(
    options.downloadDir,
    "archive-" + createHash("sha256").update(JSON.stringify(source)).digest("hex").slice(0, 16),
  );
  await mkdir(root, { recursive: true });
  const file = path.join(root, targetName);
  const ready = async () => {
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info && (!info.isFile() || info.size > size))
      throw Error("本地原包路径冲突，请检查下载目录");
    return info?.size === size;
  };
  const port = options.port ?? 9337;
  const signal = AbortSignal.any([
    AbortSignal.timeout(options.localArchiveTimeoutMs),
    ...(options.signal ? [options.signal] : []),
  ]);
  signal.throwIfAborted();
  if (!(await ready())) {
    const submission = await submit(port, { ...source, isDirectory: false, downloadRoot: root });
    if (!submission.submitted) throw Error("原压缩包下载提交失败：" + submission.error);
  }
  // The caller waits outside the serialized Baidu page operation.
  return {
    share,
    downloadRoot: root,
    completed: false,
    skippedExisting: false,
    async finishLocalArchive() {
      let downloaded = false;
      try {
        log("等待原压缩包下载：" + targetName);
        while (!(await ready())) {
          signal.throwIfAborted();
          const task = await inspect?.({ port, targetName, expectedDownloadRoot: root }).catch(
            () => undefined,
          );
          if (
            task?.found &&
            !task.completed &&
            /^(5)$|失败|错误|failed|error/i.test(task.status ?? "")
          )
            throw Error("网盘客户端原包下载失败，请查看客户端传输列表");
          options.onArchiveProgress?.("网盘正在下载原压缩包", task?.finishSize ?? 0, size);
          await delay(2500, undefined, { signal });
        }
        signal.throwIfAborted();
        downloaded = true;
        log("开始本地解压：" + targetName);
        const result = await extractLocalEpisodes(
          file,
          root,
          options.expectedEpisodeCount,
          signal,
          (done, total) => options.onArchiveProgress?.("本地文件正在解压", done, total),
        );
        log("本地解压完成：" + result.inferredEpisodeCount + " 集");
        return {
          share: { ...share, name: targetName },
          downloadRoot: root,
          ...result,
          completed: true,
          skippedExisting: false,
        };
      } catch (error) {
        if (signal.aborted) {
          if (!downloaded)
            await control({ port, targetName, expectedDownloadRoot: root, action: "pause" }).catch(
              () => undefined,
            );
          signal.throwIfAborted();
        }
        if (!downloaded) throw error;
        throw Error("本地解压失败：" + targetName + "；" + String(error).slice(0, 400), {
          cause: error,
        });
      }
    },
  };
}
