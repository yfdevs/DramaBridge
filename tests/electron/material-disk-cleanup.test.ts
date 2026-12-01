import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MaterialDiskCleanup, isDownloadStorageError, baiduDownloadFailureReason } from "../../electron/core/material-disk-cleanup";

const now = Date.now();
async function fixture(t: test.TestContext, count = 19) {
  const root = await mkdtemp(path.join(os.tmpdir(), "drama-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories: string[] = [];
  for (let i = 0; i < count; i++) {
    const directory = path.join(root, `folder-${i}`);
    await mkdir(directory);
    // These folders deliberately have no video files or download records.
    await writeFile(path.join(directory, "ordinary.txt"), "data");
    const time = new Date(now - (30 - i) * 60_000);
    await utimes(directory, time, time);
    directories.push(directory);
  }
  const protectedPaths = new Set<string>();
  let usage = 100;
  let onDisk = () => {};
  const cleaner = new MaterialDiskCleanup({
    roots: () => [root], protectedPaths: () => protectedPaths,
    disk: async directory => {
      onDisk();
      return { directory, usedPercent: usage, totalBytes: 1000, usedBytes: usage * 10, availableBytes: (100 - usage) * 10 };
    },
    report: () => {},
  });
  return { root, directories, protectedPaths, cleaner, setUsage: (value: number) => { usage = value; }, setOnDisk: (fn: () => void) => { onDisk = fn; } };
}
const exists = (file: string) => access(file).then(() => true, () => false);

test("pressured disks delete every idle folder without reserving a fixed count", async t => {
  const f = await fixture(t);
  const result = await f.cleaner.run();
  assert.deepEqual(result.deleted, f.directories);
  assert.equal(result.retainedDirectoryCount, 0);
  assert.equal(result.scannedDirectories, 19);
  for (const directory of f.directories) assert.equal(await exists(directory), false);
});

test("a triggered cleanup finishes even after utilization drops below 75 percent", async t => {
  const f = await fixture(t);
  let probes = 0;
  f.setOnDisk(() => { if (++probes >= 2) f.setUsage(20); });
  assert.deepEqual((await f.cleaner.run()).deleted, f.directories);
});

test("below threshold does not delete, while exactly 80 triggers cleanup", async t => {
  const f = await fixture(t);
  f.setUsage(79.9);
  assert.deepEqual((await f.cleaner.run()).deleted, []);
  f.setUsage(80);
  assert.equal((await f.cleaner.run()).deleted.length, 19);
});

test("only active sources and download directories remain protected, including nested files", async t => {
  const f = await fixture(t);
  f.protectedPaths.add(f.directories[0]);
  f.protectedPaths.add(path.join(f.directories[1], "active-video.mp4"));
  await utimes(f.directories[2], new Date(now), new Date(now));
  const result = await f.cleaner.run();
  for (const index of [0, 1]) assert.equal(await exists(f.directories[index]), true);
  assert.equal(await exists(f.directories[2]), false);
  assert.equal(result.retainedDirectoryCount, 2);
  assert.ok(result.deleted.includes(f.directories[3]));
  assert.ok(result.skipped.some(item => item.path === f.directories[0] && item.reason.includes("正在使用")));
});

test("task protection acquired during enumeration is checked immediately before deletion", async t => {
  const f = await fixture(t);
  f.setOnDisk(() => f.protectedPaths.add(f.directories[0]));
  await f.cleaner.run();
  assert.equal(await exists(f.directories[0]), true);
});

test("junctions cannot redirect recursive deletion outside the configured root", async t => {
  const f = await fixture(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), "drama-preserve-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "keep.txt"), "keep");
  const link = path.join(f.root, "linked-folder");
  await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
  await f.cleaner.run();
  assert.equal(await exists(path.join(outside, "keep.txt")), true);
  assert.equal(await exists(link), true);
});

test("concurrent checks share one sweep", async t => {
  const f = await fixture(t);
  const first = f.cleaner.run();
  assert.equal(first, f.cleaner.run());
  assert.equal((await first).deleted.length, 19);
});

test("even one idle folder is eligible on a full disk", async t => {
  const f = await fixture(t, 1);
  const result = await f.cleaner.run();
  assert.deepEqual(result.deleted, f.directories);
  assert.equal(result.retainedDirectoryCount, 0);
});

test("preview produces a concrete plan without changing files", async t => {
  const f = await fixture(t);
  const result = await f.cleaner.run({ dryRun: true });
  assert.deepEqual(result.planned, f.directories);
  assert.deepEqual(result.deleted, []);
  for (const directory of f.directories) assert.equal(await exists(directory), true);
});

test("metadata failures and protection acquired while hashing never delete the folder", async t => {
  const f = await fixture(t, 1);
  for (const failure of [false, true]) {
    const cleaner = new MaterialDiskCleanup({ roots: () => [f.root], protectedPaths: () => f.protectedPaths,
      disk: async directory => ({ directory, usedPercent: 90, totalBytes: 100, usedBytes: 90, availableBytes: 10 }),
      beforeDelete: async directory => { if (failure) throw new Error("journal failed"); f.protectedPaths.add(directory); }, report: () => {} });
    f.protectedPaths.clear();
    const result = await cleaner.run();
    assert.deepEqual(result.deleted, []);
    assert.equal(await exists(f.directories[0]), true);
    if (failure) assert.match(result.failures[0], /journal failed/);
  }
});

test("cleanup never deletes root files or accepts a filesystem root", async t => {
  const f = await fixture(t);
  const file = path.join(f.root, "keep-file.txt");
  await writeFile(file, "keep");
  await f.cleaner.run();
  assert.equal(await exists(file), true);
  const unsafe = new MaterialDiskCleanup({ roots: () => [path.parse(f.root).root], protectedPaths: () => [], report: () => {} });
  const result = await unsafe.run();
  assert.equal(result.deleted.length, 0);
  assert.equal(result.failures.length, 1);
});

test("task feedback distinguishes local disks from Baidu cloud quota without guessing", () => {
  for (const message of ["ENOSPC: no space left on device", "百度网盘客户端下载失败：磁盘空间不足", "本地磁盘已满"]) {
    assert.match(baiduDownloadFailureReason(message), /BAIDU_NETDISK_DISK_FULL.*本地素材盘空间不足/);
  }
  for (const message of ["百度网盘空间不足", "保存分享到网盘失败：空间不足；errno=-99", "转存失败：容量已满", "百度网盘云端容量超过限制"]) {
    assert.equal(isDownloadStorageError(message), false);
    const reason = baiduDownloadFailureReason(message);
    assert.match(reason, /BAIDU_NETDISK_CLOUD_FULL.*百度网盘云端空间不足/);
    assert.doesNotMatch(reason, /本地素材盘空间不足/);
  }
  for (const message of ["HTTP 503", "[download-task-failed] 百度网盘客户端下载失败（状态5）", "空间不足，位置未知"]) {
    assert.equal(baiduDownloadFailureReason(message), message);
  }
  const original = "[BAIDU_NETDISK_DISK_FULL] 本地磁盘空间不足，剩余0.01GB";
  assert.equal(baiduDownloadFailureReason(original), original);
});
