const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { copyFile, link, mkdir, readFile, readdir, rename, rm, stat, writeFile } = require("node:fs/promises");
const path = require("node:path");

async function hashFile(file, size) {
  const hash = createHash("sha256");
  if (size <= 1024 * 1024) return hash.update(await readFile(file)).digest("hex");
  for await (const chunk of createReadStream(file, { highWaterMark: 2 * 1024 * 1024 })) hash.update(chunk);
  return hash.digest("hex");
}

async function staticFingerprint(directory, replace, settings) {
  const hash = createHash("sha256").update(JSON.stringify(settings));
  const found = new Set();
  async function visit(relative) {
    const entries = await readdir(path.join(directory, relative), { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const name = path.posix.join(relative, entry.name);
      const file = path.join(directory, name);
      if (entry.isDirectory()) {
        hash.update(JSON.stringify(["dir", name]));
        await visit(name);
      } else if (entry.isFile()) {
        const info = await stat(file);
        if (replace.includes(name)) {
          found.add(name);
          hash.update(JSON.stringify(["replace", name]));
        } else {
          hash.update(JSON.stringify(["file", name, info.mode, info.size, await hashFile(file, info.size)]));
        }
      } else {
        throw new Error(`unsupported archive entry: ${name}`);
      }
    }
  }
  await visit("");
  if (found.size !== replace.length) throw new Error("expected application files are missing");
  return hash.digest("hex");
}

function updateArchive(tool, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(tool, args, { cwd, windowsHide: true, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error(`7-Zip exited with ${code}`)));
  });
}

module.exports = async function archiveWindowsRelease({
  archiveFile, appOutDir, executable, compression, compressArgs, get7za, createArchive,
  cache = path.join(__dirname, "..", ".cache", "nsis-payload"),
}) {
  // Only the standard, non-solid x64 NSIS payload is eligible. The installer,
  // signatures, update metadata and block map are built normally every time.
  const replace = [executable, "resources/app.asar"];
  const mediaMask = /^\*\.(avi|mov|m4v|mp4|m4p|qt|mkv|webm|vmdk)$/;
  // electron-builder otherwise considers a newer archive in a retried output
  // directory current, even when application files have since changed.
  await rm(archiveFile, { force: true });
  if (!compression.withoutDir || compression.solid !== false || path.basename(executable) !== executable ||
      compression.excluded?.some(mask => !mediaMask.test(mask))) return createArchive();

  // Electron can leave a machine-specific debug.log beside its executable.
  // The local Electron distribution is copied wholesale by electron-builder.
  await rm(path.join(appOutDir, "debug.log"), { force: true });
  const payload = path.join(cache, "windows-x64.7z");
  const receipt = path.join(cache, "windows-x64.json");
  let key;
  try {
    const tool = await get7za();
    key = await staticFingerprint(appOutDir, replace, [1, compression, compressArgs, await hashFile(tool)]);
    const saved = JSON.parse(await readFile(receipt, "utf8"));
    if (saved.key === key) {
      // Pin this exact generation if another build replaces the cache during
      // verification. Both names are in the cache directory on the same volume.
      const source = path.join(cache, randomUUID() + ".7z");
      try {
        await link(payload, source).catch(() => copyFile(payload, source));
        if (await hashFile(source) !== saved.sha256) throw new Error("cached archive checksum mismatch");
        // -u- keeps the cache read-only. Write a new archive directly, forcing
        // replacement even if the new app has the same size and timestamp.
        await updateArchive(tool, ["u", ...compressArgs.slice(1), "-u-",
          "-up1q1r2x2y2z2w2!" + archiveFile, source, ...replace], appOutDir);
      } finally {
        await rm(source, { force: true });
      }
      console.log("Reused compressed Windows runtime files and replaced the current application.");
      return;
    }
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Windows archive cache miss:", error.message);
  }

  await rm(archiveFile, { force: true });
  await createArchive();
  if (!key) return;
  const id = randomUUID();
  const tempArchive = path.join(cache, id + ".7z");
  const tempReceipt = path.join(cache, id + ".json");
  try {
    await mkdir(cache, { recursive: true });
    await copyFile(archiveFile, tempArchive);
    await writeFile(tempReceipt, JSON.stringify({ key, sha256: await hashFile(tempArchive) }));
    await rename(tempArchive, payload);
    await rename(tempReceipt, receipt);
    console.log("Cached compressed Windows runtime files for the next release.");
  } catch (error) {
    console.warn("Could not store the Windows archive cache:", error.message);
  } finally {
    await Promise.all([tempArchive, tempReceipt].map(file => rm(file, { force: true }).catch(() => {})));
  }
};
