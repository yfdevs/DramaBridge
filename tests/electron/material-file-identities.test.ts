import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { captureMaterialFileIdentities, matchMaterialFileIdentities, preserveOriginalMaterialTimes } from "../../electron/core/material-file-identities";

test("byte-identical redownloads retain the legacy PDD manifest across multiple cleanup cycles", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "material-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "剧名 - 第1集.mp4");
  await writeFile(file, "original video bytes");
  await utimes(file, 12345, 12345.123456);
  const original = await captureMaterialFileIdentities(root);
  const fingerprint = (mtime: number) => createHash("sha256").update(JSON.stringify([path.basename(file), original[0].size, mtime])).digest("hex");
  const oldManifest = fingerprint(original[0].modifiedMs);
  await rm(file);
  await writeFile(file, "original video bytes");
  const before = (await stat(file)).mtimeMs;
  const matched = await matchMaterialFileIdentities(root, original);
  assert.notEqual(before, original[0].modifiedMs);
  assert.equal(fingerprint(matched[file]), oldManifest);
  assert.equal((await stat(file)).mtimeMs, before); // Do not rewrite physical timestamps.
  const nextCapture = preserveOriginalMaterialTimes(await captureMaterialFileIdentities(root), original);
  assert.equal(nextCapture[0].modifiedMs, original[0].modifiedMs);
});

test("same-size changed videos cannot reuse old timestamps; repair caches are excluded", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "material-integrity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "1.mp4"), "aaaa");
  await mkdir(path.join(root, ".pinduoduo-1080p"));
  await writeFile(path.join(root, ".pinduoduo-1080p", "repair.mp4"), "cached");
  const records = await captureMaterialFileIdentities(root);
  assert.equal(records.length, 1);
  await writeFile(path.join(root, "1.mp4"), "bbbb");
  await assert.rejects(() => matchMaterialFileIdentities(root, records), /内容已变化/);
  assert.deepEqual(await matchMaterialFileIdentities(root, [{ ...records[0], relativePath: "../outside.mp4" }]), {});
});
