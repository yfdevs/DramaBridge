import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import archiveRelease from "../../scripts/nsis-archive-cache.cjs";

const require = createRequire(import.meta.url);
const builder = createRequire(require.resolve("electron-builder/package.json"));
const { archive, compute7zCompressArgs } = builder("app-builder-lib/out/targets/archive");
const { getPath7za } = builder("app-builder-lib/out/toolsets/7zip");

test("a new Windows release replaces app files and invalidates changed or damaged runtime caches", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "dramabridge-nsis-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appOutDir = path.join(root, "app");
  const cache = path.join(root, "cache");
  const archiveFile = path.join(root, "release.7z");
  await mkdir(path.join(appOutDir, "resources"), { recursive: true });
  const tool = await getPath7za();
  const compression = { withoutDir: true, solid: false, dictSize: 1, compression: "normal" };
  let coldBuilds = 0;
  const pack = () => archiveRelease({
    appOutDir, cache, archiveFile, executable: "Example.exe", compression,
    compressArgs: compute7zCompressArgs("7z", compression), get7za: () => tool,
    createArchive() { coldBuilds++; return archive("7z", archiveFile, appOutDir, compression); },
  });
  const put = (name, data) => writeFile(path.join(appOutDir, name), data);
  const extract = name => execFileSync(tool, ["x", "-so", archiveFile, name], { encoding: "utf8" });
  await put("Example.exe", "old");
  await put("resources/app.asar", "old");
  await put("resources/runtime", "unchanged");
  await put("debug.log", "local build diagnostics");
  await pack();
  await put("Example.exe", "new");
  await put("resources/app.asar", "new");
  await put("debug.log", "different local build diagnostics");
  // Old mtimes and equal lengths must still overwrite the cached entries.
  await utimes(path.join(appOutDir, "Example.exe"), 1, 1);
  await utimes(path.join(appOutDir, "resources/app.asar"), 1, 1);
  await pack();
  assert.equal(coldBuilds, 1);
  assert.equal(extract("Example.exe"), "new");
  assert.equal(extract("resources/app.asar"), "new");
  assert.equal(extract("resources/runtime"), "unchanged");
  assert.doesNotMatch(execFileSync(tool, ["l", "-slt", archiveFile], { encoding: "utf8" }), /Path = debug\.log/);
  await put("resources/runtime", "different");
  await pack();
  assert.equal(coldBuilds, 2);
  assert.equal(extract("resources/runtime"), "different");
  await writeFile(path.join(cache, "windows-x64.7z"), "damaged");
  await pack();
  assert.equal(coldBuilds, 3);
  assert.equal(extract("resources/runtime"), "different");
  await rm(path.join(appOutDir, "resources/runtime"));
  await pack();
  assert.equal(coldBuilds, 4);
  assert.doesNotMatch(execFileSync(tool, ["l", "-slt", archiveFile], { encoding: "utf8" }), /Path = resources[\\/]runtime/);
});
