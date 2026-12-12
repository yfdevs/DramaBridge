import { createReadStream } from "node:fs";
import { access, copyFile, mkdir, readFile, readdir, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import yaml from "js-yaml";
import semver from "semver";
import { renamePublishedFile } from "./rename-published-file.mjs";

const root = path.resolve(import.meta.dirname, "..");
const destination = "D:/FileServer/dramabridge";
const retainedVersions = 5;

async function cleanPublishedVersions(target, currentVersion) {
  const entries = await readdir(target, { withFileTypes: true });
  const artifacts = entries.filter(entry => entry.isFile()).flatMap(entry => {
    const match = /^DramaBridge-Windows-(\d+\.\d+\.\d+)-Setup\.exe(?:\.blockmap)?$/.exec(entry.name);
    return match && semver.valid(match[1]) && semver.lte(match[1], currentVersion)
      ? [{ name: entry.name, version: match[1] }] : [];
  });
  const versions = [...new Set(artifacts.filter(file => file.name.endsWith(".exe")).map(file => file.version))];
  const keep = new Set([currentVersion, ...semver.rsort(versions).filter(version => version !== currentVersion).slice(0, retainedVersions - 1)]);
  for (const file of artifacts) {
    if (!keep.has(file.version)) await rm(path.join(target, file.name), { force: true });
  }
}

export async function cleanUploadedVersion(staging, version) {
  // Only remove the three release files, never unrelated files or active upload temporaries.
  if (!/^\d+\.\d+\.\d+$/.test(version) || !semver.valid(version)) throw new Error("无效清理版本");
  const directory = path.resolve(staging, version);
  if (path.dirname(directory) !== path.resolve(staging)) throw new Error("清理目录越界");
  const installer = `DramaBridge-Windows-${version}-Setup.exe`;
  for (const name of [installer, `${installer}.blockmap`, "latest.yml"]) {
    await rm(path.join(directory, name), { force: true });
  }
  try { await rmdir(directory); }
  catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
}

export async function checkFileServer() {
  // Do not silently create a new server root when a drive or mapping is missing.
  await access("D:/FileServer/file-server.ps1");
  const response = await fetch("http://127.0.0.1:8080/", { signal: AbortSignal.timeout(5000) });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`本地文件服务器不可用：HTTP ${response.status}`);
  await mkdir(destination, { recursive: true });
}

async function digest(file) {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("base64");
}

export async function publishFileServer({ version, releaseRoot = path.join(root, "release"), target = destination } = {}) {
  if (!semver.valid(version)) throw new Error("发布版本号无效");
  const release = path.join(releaseRoot, version);
  const manifestPath = path.join(target, "latest.yml");
  const manifest = await readFile(path.join(release, "latest.yml"), "utf8");
  const metadata = yaml.load(manifest);
  const installer = `DramaBridge-Windows-${version}-Setup.exe`;
  if (metadata?.version !== version || metadata.files?.length !== 1 || metadata.files[0].url !== installer || metadata.path !== installer) {
    throw new Error("发布清单与当前版本安装包不匹配");
  }
  const source = path.join(release, installer);
  const info = await stat(source);
  const hash = await digest(source);
  if (hash !== metadata.files[0].sha512 || hash !== metadata.sha512 || info.size !== metadata.files[0].size) {
    throw new Error("安装包 SHA512 或大小校验失败");
  }
  const blockmap = `${source}.blockmap`;
  if (!(await stat(blockmap)).size) throw new Error("安装包 blockmap 为空");
  await mkdir(target, { recursive: true });
  // Serialize local publishers so the visible feed cannot go backwards.
  const lock = path.join(target, ".publish.lock");
  await mkdir(lock);
  const temporary = [];
  try {
    let previous;
    try { previous = yaml.load(await readFile(manifestPath, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (previous && (!semver.valid(previous.version) || semver.gt(previous.version, version))) {
      throw new Error("服务器已有更高版本或无效清单，拒绝覆盖");
    }
    if (previous?.version === version && previous.sha512 !== hash) {
      throw new Error("同一版本已发布不同安装包，请增加版本号");
    }
    for (const name of [installer, `${installer}.blockmap`]) {
      const output = path.join(target, name);
      const temp = `${output}.${randomUUID()}.tmp`;
      temporary.push(temp);
      await copyFile(path.join(release, name), temp);
      if (name === installer && await digest(temp) !== hash) throw new Error("复制后安装包校验失败");
      await renamePublishedFile(temp, output);
    }
    const tempManifest = `${manifestPath}.${randomUUID()}.tmp`;
    temporary.push(tempManifest);
    await writeFile(tempManifest, manifest);
    await renamePublishedFile(tempManifest, manifestPath);
    // Cleanup errors must not turn an already published release into a failed release.
    try { await cleanPublishedVersions(target, version); }
    catch (error) { console.warn(`发布成功，旧版本清理未完成：${error.message}`); }
  } finally {
    // Always attempt lock removal, and never report a committed release as
    // failed (or hide the original publish error) because cleanup failed.
    const cleanup = await Promise.allSettled([
      ...temporary.map(file => rm(file, { force: true, maxRetries: 5, retryDelay: 100 })),
      rm(lock, { recursive: true, maxRetries: 5, retryDelay: 100 }),
    ]);
    for (const result of cleanup) {
      if (result.status === "rejected") console.warn(`发布临时文件或锁清理未完成：${result.reason.message}`);
    }
  }
  console.log(`文件服务器发布完成：${version} → ${target}`);
}

export function publishOptions(args = process.argv.slice(2)) {
  const value = name => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`缺少参数 ${name}`);
    return args[index + 1];
  };
  return {
    upload: args.includes("--upload"),
    url: value("--url") ?? "http://183.36.254.108:18080",
    tokenFile: value("--token-file") ?? path.join(process.env.LOCALAPPDATA ?? process.env.HOME ?? ".", "FileServer", "upload-token"),
  };
}

async function uploadRequest(options, pathname, init = {}) {
  const token = (await readFile(options.tokenFile, "utf8")).trim();
  if (!token) throw new Error("上传密钥为空");
  const response = await fetch(new URL(pathname, options.url), {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(60 * 60_000),
  });
  const message = await response.text();
  if (!response.ok) throw new Error(`上传接口失败：HTTP ${response.status} ${message}`);
}

export async function checkPublishTarget(options) {
  if (options.upload) await uploadRequest(options, "/api/releases");
  else await checkFileServer();
}

export async function publishRelease(version, options) {
  if (!options.upload) return publishFileServer({ version });
  const release = path.join(root, "release", version);
  const installer = `DramaBridge-Windows-${version}-Setup.exe`;
  for (const name of [installer, `${installer}.blockmap`, "latest.yml"]) {
    const file = path.join(release, name);
    const { size } = await stat(file);
    console.log(`上传：${name}（${(size / 1024 / 1024).toFixed(1)} MB）`);
    await uploadRequest(options, `/api/releases/${version}/${name}`, {
      method: "PUT", body: createReadStream(file), duplex: "half",
      headers: { "content-length": String(size), "content-type": "application/octet-stream" },
    });
  }
  await uploadRequest(options, `/api/releases/${version}/publish`, { method: "POST" });
  console.log(`文件服务器上传发布完成：${version}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = publishOptions();
    await checkPublishTarget(options);
    const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    await publishRelease(version, options);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
