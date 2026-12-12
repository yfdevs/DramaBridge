import { lstat, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { systemInstallLocations, verifyInstalledClient, type InstallLocations } from "./install-locations.js";

export function normalizeBaiduInstallPath(value: string) {
  return value
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .trim();
}

export function baiduDirectoryExecutableCandidates(directory: string) {
  return [
    path.join(directory, "Contents", "MacOS", "BaiduNetdisk"),
    path.join(directory, "BaiduNetdisk.app", "Contents", "MacOS", "BaiduNetdisk"),
    path.join(directory, "BaiduNetdisk"),
    ...windowsExecutableCandidates(directory),
  ];
}

function windowsExecutableCandidates(directory: string) {
  return [
    path.join(directory, "module", "BrowserEngine", "BaiduNetdiskUnite.exe"),
    path.join(directory, "BaiduNetdiskUnite.exe"),
    path.join(directory, "BaiduNetdisk.exe"),
  ];
}

type InstallEnvironment = {
  appData?: string;
  localAppData?: string;
  homeDir: string;
  platform?: NodeJS.Platform;
  drives?: string[];
};

export function defaultBaiduInstallRoots(options: InstallEnvironment) {
  if (options.platform === "darwin") {
    return ["/Applications/BaiduNetdisk.app", path.posix.join(options.homeDir, "Applications", "BaiduNetdisk.app")];
  }
  const join = path.win32.join;
  const roaming = options.appData || join(options.homeDir, "AppData", "Roaming");
  const local = options.localAppData || join(options.homeDir, "AppData", "Local");
  const roots = [
    join(roaming, "baidu", "BaiduNetdisk"),
    join(local, "baidu", "BaiduNetdisk"),
    join(local, "Programs", "BaiduNetdisk"),
    join(options.homeDir, "AppData", "Roaming", "baidu", "BaiduNetdisk"),
    ...(options.drives ?? []).flatMap((drive) => [
      join(drive, "BaiduNetdisk"),
      join(drive, "baidu", "BaiduNetdisk"),
      join(drive, "Program Files", "BaiduNetdisk"),
      join(drive, "Program Files (x86)", "BaiduNetdisk"),
    ]),
  ];
  return [...new Set(roots)];
}

async function kind(location: string) {
  return stat(location).then(
    (info) => (info.isFile() ? "file" : info.isDirectory() ? "directory" : null),
    () => null,
  );
}

async function resolveExplicitPath(explicit: string) {
  const explicitKind = await kind(explicit);
  if (explicitKind === "file") return explicit;
  if (explicitKind === "directory") {
    for (const candidate of baiduDirectoryExecutableCandidates(explicit)) {
      if ((await kind(candidate)) === "file") return candidate;
    }
    throw new Error("所选目录中没有找到百度网盘，请选择 BaiduNetdisk 安装文件夹或 BaiduNetdisk.app：" + explicit);
  }
  throw new Error("百度网盘安装目录或启动文件不存在：" + explicit);
}

// Use directory entries rather than probing every possible filename in every
// folder. Visit shallow paths first, with bounded I/O and no depth cutoff.
async function searchLocalDirectories(
  roots: string[],
  mac: boolean,
  inspect: (directory: string) => Promise<string | undefined>,
  signal?: AbortSignal,
) {
  let level = [...new Set(roots)];
  while (level.length) {
    const next: string[] = [];
    const likely: string[] = [];
    for (let i = 0; i < level.length; i += 4) {
      signal?.throwIfAborted();
      const batch = level.slice(i, i + 4);
      const listings = await Promise.all(batch.map(dir => readdir(dir, { withFileTypes: true }).catch(() => [])));
      for (const [index, entries] of listings.entries()) {
        const directory = batch[index]!;
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue; // Includes Windows junctions.
          if (entry.isDirectory()) {
            if (/^(\$Recycle\.Bin|\.Trashes|\.Trash)$/i.test(entry.name)) continue;
            const child = path.join(directory, entry.name);
            const bundle = mac && entry.name.endsWith(".app");
            if (bundle || (!mac && /^(BaiduNetdisk|百度网盘|BrowserEngine)$/i.test(entry.name))) {
              const found = await inspect(child);
              if (found) return found;
              if (bundle) continue;
            }
            (/baidu|百度|软件|program files/i.test(entry.name) ? likely : next).push(child);
          } else if (!mac && entry.isFile() && /^BaiduNetdisk(?:Unite)?\.exe$/i.test(entry.name)) {
            const found = await inspect(directory);
            if (found) return found;
          }
        }
      }
    }
    level = likely.concat(next);
  }
}

type DiscoveryOptions = {
  quickOnly?: boolean;
  lastDetectedPath?: string;
  signal?: AbortSignal;
};

export function createBaiduExecutableFinder(
  environment: InstallEnvironment & { platform: NodeJS.Platform },
  locations = systemInstallLocations,
  verify = verifyInstalledClient,
) {
  const { platform, homeDir } = environment;
  const mac = platform === "darwin";
  const common = defaultBaiduInstallRoots(environment);
  let knownPath: string | undefined;
  const signatures = new Map<string, { identity: string; valid: boolean; expires: number }>();
  let locationsCache: { expires: number; pending: Promise<InstallLocations> } | undefined;
  let quick: Promise<string | undefined> | undefined;
  let scan: Promise<string | undefined> | undefined;

  function getLocations() {
    if (!locationsCache || locationsCache.expires <= Date.now()) {
      locationsCache = {
        expires: Date.now() + 30_000,
        pending: locations(platform, homeDir).catch(() => ({ hints: [], roots: [homeDir] })),
      };
    }
    return locationsCache.pending;
  }

  async function inspect(directory: string) {
    if (await kind(directory) !== "directory") return;
    const candidates = mac
      ? [path.join(directory, "Contents", "MacOS", "BaiduNetdisk")]
      : windowsExecutableCandidates(directory);
    for (const candidate of candidates) {
      const info = await lstat(candidate).catch(() => undefined);
      if (!info?.isFile()) continue;
      // Our managed launchers also contain signed client executables, but
      // have resources/app/main.cjs instead of the installed client's ASAR.
      const parent = path.dirname(candidate);
      if (mac || /BaiduNetdiskUnite\.exe$/i.test(candidate)) {
        const resources = mac ? path.join(directory, "Contents", "Resources") : path.join(parent, "resources");
        if (!(await kind(path.join(resources, "app.asar")))) continue;
      } else if (await kind(path.join(parent, "resources", "app", "main.cjs"))) continue;
      // A stale shortcut can point to the same rejected file on every status
      // poll. Retry failures after a short delay, or immediately on replacement.
      const identity = [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
      let signature = signatures.get(candidate);
      if (signature?.identity !== identity || signature.expires <= Date.now()) {
        const valid = await verify(candidate);
        signature = { identity, valid, expires: valid ? Infinity : Date.now() + 30_000 };
        signatures.set(candidate, signature);
      }
      if (!signature.valid) continue;
      knownPath = candidate;
      return candidate;
    }
  }

  async function quickSearch(lastDetectedPath?: string) {
    const checked = new Set<string>();
    async function check(directory: string) {
      if (checked.has(directory)) return;
      checked.add(directory);
      return inspect(directory);
    }

    for (const previous of [knownPath, lastDetectedPath]) {
      if (!previous || !path.isAbsolute(previous)) continue;
      const directory = mac ? path.resolve(previous, "../../..") : path.dirname(previous);
      const found = await check(directory);
      if (found) return found;
    }
    if (knownPath) {
      knownPath = undefined;
      locationsCache = undefined;
    }
    for (const directory of common) {
      const found = await check(directory);
      if (found) return found;
    }
    const { hints, roots } = await getLocations();
    for (const directory of [...hints, ...defaultBaiduInstallRoots({ ...environment, drives: roots })]) {
      const found = await check(directory);
      if (found) return found;
    }
  }

  return async function findBaiduNetdiskExecutable(explicitPath?: string, options: DiscoveryOptions = {}) {
    const explicit = normalizeBaiduInstallPath(explicitPath ?? "");
    if (explicit) return resolveExplicitPath(explicit);
    quick ??= quickSearch(options.lastDetectedPath).finally(() => { quick = undefined; });
    const found = await quick;
    if (found) return found;
    if (!options.quickOnly && (mac || platform === "win32")) {
      const { roots } = await getLocations();
      scan ??= searchLocalDirectories(roots, mac, inspect, options.signal).finally(() => { scan = undefined; });
      const result = await scan;
      if (result) return result;
    }
    throw new Error("未找到可用的百度网盘客户端，请确认已安装，或手动选择安装目录");
  };
}

export const findBaiduNetdiskExecutable = createBaiduExecutableFinder({
  appData: process.env.APPDATA,
  localAppData: process.env.LOCALAPPDATA,
  homeDir: os.homedir(),
  platform: process.platform,
});
