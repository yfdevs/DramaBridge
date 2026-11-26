import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cleanupRunCache } from "../../electron/core/run-cache-cleanup";

const now = Date.now();
const hour = 60 * 60 * 1000;
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "run-cache-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories: string[] = [];
  for (let i = 0; i < 6; i++) {
    const directory = path.join(root, i.toString(16).padStart(24, "0"));
    await mkdir(directory);
    await writeFile(path.join(directory, "BaiduNetdiskUnite.exe"), "runtime");
    const time = new Date(now - (20 - i) * hour);
    await utimes(directory, time, time);
    directories.push(directory);
  }
  return { root, directories };
}
const exists = (file: string) => access(file).then(() => true, () => false);

test("keeps newest two launcher copies, running copies and recent preparations", async t => {
  const f = await fixture(t);
  const time = new Date(now - hour);
  await utimes(f.directories[1], time, time);
  const result = await cleanupRunCache({ root: f.root, kind: "launchers", now,
    activePaths: [path.join(f.directories[0], "BaiduNetdiskUnite.exe")] });
  assert.deepEqual(result.deleted.sort(), f.directories.slice(2, 5));
  assert.ok(await exists(f.directories[0]));
  assert.ok(await exists(f.directories[1]));
  assert.ok(await exists(f.directories[5]));
});

test("diagnostics expire after seven days or two hours under disk pressure, protecting active command arguments", async t => {
  const f = await fixture(t);
  const original = await cleanupRunCache({ root: f.root, kind: "diagnostics", now, activePaths: [] });
  assert.equal(original.deleted.length, 0);
  const pressured = await cleanupRunCache({ root: f.root, kind: "diagnostics", now,
    activePaths: [], activeCommands: [`ffmpeg -i "${path.join(f.directories[0], "video.mp4")}"`], diskPressure: true });
  assert.equal(pressured.deleted.length, 5);
  assert.ok(await exists(f.directories[0]));
});

test("normal diagnostics cleanup removes expired output and launcher cleanup lets new preparations finish", async t => {
  const f = await fixture(t);
  const expired = new Date(now - 8 * 24 * hour);
  await utimes(f.directories[0], expired, expired);
  const result = await cleanupRunCache({ root: f.root, kind: "diagnostics", now, activePaths: [] });
  assert.deepEqual(result.deleted, [f.directories[0]]);
  for (const directory of f.directories.slice(1)) {
    const recent = new Date(now - hour);
    await utimes(directory, recent, recent);
  }
  const launchers = await cleanupRunCache({ root: f.root, kind: "launchers", now, activePaths: [] });
  assert.equal(launchers.deleted.length, 0);
});

test("preview leaves files untouched; unrelated directories and junction targets are never removed", async t => {
  const f = await fixture(t);
  const unrelated = path.join(f.root, "accounts");
  await mkdir(unrelated);
  const target = path.join(f.root, "data");
  await mkdir(target);
  const junction = path.join(f.root, "abcdefabcdefabcdefabcdef");
  await symlink(target, junction, process.platform === "win32" ? "junction" : "dir");
  const preview = await cleanupRunCache({ root: f.root, kind: "launchers", now, activePaths: [], dryRun: true });
  assert.equal(preview.planned.length, 4);
  assert.equal(preview.deleted.length, 0);
  assert.equal((await readdir(f.root)).length, 9);
  await cleanupRunCache({ root: f.root, kind: "launchers", now, activePaths: [] });
  assert.ok(await exists(unrelated));
  assert.ok(await exists(target));
  assert.ok(await exists(junction));
  const linkedRoot = await cleanupRunCache({ root: junction, kind: "diagnostics", activePaths: [], diskPressure: true });
  assert.equal(linkedRoot.planned.length, 0);
  await assert.rejects(cleanupRunCache({ root: path.parse(f.root).root, kind: "launchers", activePaths: [] }));
});
