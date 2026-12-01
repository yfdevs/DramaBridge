import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";

export type MaterialFileIdentity = { relativePath: string; size: number; modifiedMs: number; sha256: string };
export function preserveOriginalMaterialTimes(current: MaterialFileIdentity[], previous: MaterialFileIdentity[]): MaterialFileIdentity[] {
  const old = new Map(previous.map(record => [record.relativePath, record]));
  return current.map(record => {
    const existing = old.get(record.relativePath);
    return existing?.sha256 === record.sha256 && existing.size === record.size ? { ...record, modifiedMs: existing.modifiedMs } : record;
  });
}
const videoExtensions = new Set([".mp4", ".wmv", ".mov", ".avi", ".m4v"]);
const normalized = (value: string) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);

async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function sourceVideos(root: string, current = root): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
    const file = path.join(current, entry.name);
    if (entry.isDirectory()) files.push(...await sourceVideos(root, file));
    else if (entry.isFile() && videoExtensions.has(path.extname(file).toLowerCase())) files.push(file);
  }
  return files;
}

/** Keep only small integrity metadata; never retain video bytes in this journal. */
export async function captureMaterialFileIdentities(root: string): Promise<MaterialFileIdentity[]> {
  const records: MaterialFileIdentity[] = [];
  for (const file of await sourceVideos(root)) {
    if (normalized(await realpath(file)) !== normalized(file)) throw new Error(`素材文件包含链接：${file}`);
    const before = await lstat(file);
    const sha256 = await digest(file);
    const after = await lstat(file);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw new Error(`校验期间素材发生变化：${file}`);
    records.push({ relativePath: path.relative(root, file), size: after.size, modifiedMs: after.mtimeMs, sha256 });
  }
  return records;
}

/** Supply the original legacy checkpoint timestamp only for byte-identical downloads. */
export async function matchMaterialFileIdentities(root: string, records: MaterialFileIdentity[]): Promise<Record<string, number>> {
  const originalModifiedTimes: Record<string, number> = {};
  if (normalized(await realpath(root)) !== normalized(root)) throw new Error("素材目录包含链接，不能恢复断点时间");
  for (const record of records) {
    const file = path.resolve(root, record.relativePath);
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    const info = await lstat(file).catch(() => undefined);
    if (!info?.isFile() || info.isSymbolicLink() || info.size !== record.size || normalized(await realpath(file)) !== normalized(file)) continue;
    if (await digest(file) !== record.sha256) throw new Error(`重新下载的素材内容已变化，不能沿用旧上传断点：${record.relativePath}`);
    const after = await lstat(file);
    if (after.ino !== info.ino || after.size !== info.size || after.mtimeMs !== info.mtimeMs) continue;
    originalModifiedTimes[file] = record.modifiedMs;
  }
  return originalModifiedTimes;
}
