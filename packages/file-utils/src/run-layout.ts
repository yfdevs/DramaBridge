import { existsSync } from "node:fs";
import path from "node:path";

export function formatDateKey(date = new Date()) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

export function dailyLogFile(logDir: string, date = new Date()) {
  return path.join(logDir, `app-${formatDateKey(date)}.json`);
}

/** Pure paths only. Callers create just the directories they need. */
export function runPaths(runDataDir: string, date = new Date()) {
  const authDir = path.join(runDataDir, "auth");
  const logDir = path.join(runDataDir, "logs");
  return {
    runDataDir,
    authDir,
    accountsDir: path.join(authDir, "accounts"),
    servicesDir: path.join(authDir, "services"),
    assetsDir: path.join(runDataDir, "assets"),
    cacheDir: path.join(runDataDir, "cache"),
    dataDir: path.join(runDataDir, "data"),
    outputDir: path.join(runDataDir, "output"),
    workDir: path.join(runDataDir, "work"),
    failuresDir: path.join(runDataDir, "failures"),
    logDir,
    logFilePath: dailyLogFile(logDir, date),
  };
}

export function accountSegment(id: string) {
  const value = id.trim() || "default";
  const encoded = encodeURIComponent(value);
  if (value === "." || value === ".." || /\p{Cc}/u.test(value) || encoded.length > 255 ||
      (process.platform === "win32" && (value.endsWith(".") || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)))) {
    throw new Error("账号的浏览器目录名称无效");
  }
  return encoded;
}

export function accountProfilePaths(accountsDir: string, id: string) {
  const accountDir = path.join(accountsDir, accountSegment(id));
  return {
    accountDir,
    userDataDir: path.join(accountDir, "chromium-profile"),
    credentialStatePath: path.join(accountDir, "storage-state.json"),
  };
}

export function accountRunPaths(runDataDir: string, id = "default") {
  const { accountsDir, assetsDir, logDir, logFilePath } = runPaths(runDataDir);
  const profile = accountProfilePaths(accountsDir, id);
  return {
    runDataDir,
    ...profile,
    assetDownloadDir: path.join(assetsDir, path.basename(profile.accountDir)),
    logDir,
    logFilePath,
  };
}

export function assetPaths(accountAssets: string) {
  return {
    covers: path.join(accountAssets, "covers"),
    generatedCovers: path.join(accountAssets, "generated-covers"),
    downloads: path.join(accountAssets, "downloads"),
    proofs: path.join(accountAssets, "copyright-proofs"),
    transcodes: path.join(accountAssets, "video-transcodes"),
    tasks: path.join(accountAssets, "tasks"),
  };
}

/** Reuse existing generated images without paying for another generation. */
export function coverPath(directory: string, size?: { width: number; height: number }, legacyName?: string) {
  const file = path.join(directory, size ? `cover-${size.width}x${size.height}.jpg` : "cover.jpg");
  if (legacyName && path.basename(legacyName) === legacyName && !existsSync(file)) {
    const previous = path.join(directory, legacyName);
    if (existsSync(previous)) return previous;
  }
  return file;
}
