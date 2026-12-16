import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { selectProtectedMaterialPaths } from "../../electron/storage/baidu-netdisk/schema";
import { MaterialDiskCleanup } from "../../electron/core/material-disk-cleanup";
import { youtubeMaterialProtection } from "../../electron/platforms/youtube-drama/material-protection";

async function fixture(t: test.TestContext) {
  const base = await mkdtemp(path.join(os.tmpdir(), "youtube-protection-"));
  const root = path.join(base, "materials");
  await mkdir(path.join(base, "data"));
  const db = new DatabaseSync(path.join(base, "data", "queue.sqlite3"));
  t.after(async () => { db.close(); await rm(base, { recursive: true, force: true }); });
  db.exec("CREATE TABLE tasks(status TEXT, local_path TEXT, payload TEXT)");
  const insert = db.prepare("INSERT INTO tasks VALUES (?, ?, ?)");
  const add = (status: string, name: string, local: string | null = null) =>
    insert.run(status, local, JSON.stringify({ resourceName: name }));
  const episode = async (name: string) => {
    const directory = path.join(root, name);
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, name + " - 第103集.mp4");
    await writeFile(file, "source");
    return file;
  };
  type Open = NonNullable<Parameters<typeof youtubeMaterialProtection>[2]>;
  const open: Open = file => new DatabaseSync(file, { readOnly: true }) as unknown as ReturnType<Open>;
  const sweep = (beforeDelete?: (directory: string) => Promise<void>) => new MaterialDiskCleanup({
    roots: () => [root], protectedPaths: () => [], beforeDelete,
    openProtection: () => youtubeMaterialProtection(base, root, open),
    disk: async directory => ({ directory, usedPercent: 90, totalBytes: 100, usedBytes: 90, availableBytes: 10 }),
    report: () => {},
  }).run();
  return { db, root, add, episode, sweep };
}

test("disk pressure respects persisted owners, including failed tasks outside the visible queue", async t => {
  const { db, root, add, episode, sweep } = await fixture(t);
  const source = await episode("废壳生金，破家重圆");
  add("failed", "alias", source);
  add("completed", "shared", source);
  const keep = [source];
  for (const status of ["processing", "paused", "queued", "waiting", "downloading", "uploading"]) {
    keep.push(await episode(status));
    add(status, status);
  }
  db.exec("BEGIN");
  for (let i = 0; i < 501; i++) add("completed", String(i));
  db.exec("COMMIT");
  for (const status of ["completed", "cancelled", "deleted"]) add(status, status, await episode(status));
  const result = await sweep();
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.deleted.sort(), ["cancelled", "completed", "deleted"].map(name => path.join(root, name)));
  await Promise.all(keep.map(file => access(file)));
});

test("a task acquired during inspection protects the source before removal", async t => {
  const { add, episode, sweep } = await fixture(t);
  const file = await episode("灵鹿赐雪芝，猎女护寒山");
  const result = await sweep(async () => { add("queued", "灵鹿赐雪芝，猎女护寒山"); });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.deleted, []);
  await access(file);
});

test("an unreadable queue stops the whole sweep", async t => {
  const { db, episode, sweep } = await fixture(t);
  const files = [await episode("first"), await episode("second")];
  db.exec("DROP TABLE tasks");
  const result = await sweep();
  assert.equal(result.failures.length, 1);
  assert.deepEqual(result.deleted, []);
  await Promise.all(files.map(file => access(file)));
});

test("active downloads and the full first hour after completion survive a restart", async t => {
  const { db } = await fixture(t);
  db.exec(`
    CREATE TABLE baidu_netdisk_download_records(local_path TEXT, download_dir TEXT, state TEXT, completed_at TEXT);
    INSERT INTO baidu_netdisk_download_records VALUES
      ('queued', 'one', 'pending', NULL),
      ('writing', 'two', 'downloading', NULL),
      ('recent', 'three', 'completed', '2026-12-16T12:00:00.000Z'),
      ('idle', 'four', 'completed', '2026-12-16T11:59:59.999Z');
  `);
  const rows = db.prepare(selectProtectedMaterialPaths).all("2026-12-16T12:00:00.000Z");
  assert.deepEqual(rows.map(row => row.local_path).sort(), ["queued", "recent", "writing"]);
});
