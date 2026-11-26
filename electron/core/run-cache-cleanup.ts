import { lstat, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";

const hour = 60 * 60 * 1000;
const launcherName = /^[a-f0-9]{24}(?:-[a-f0-9-]{36})?$/i;
const contains = (parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return !relative || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** Only disposable direct children of explicitly selected cache roots are eligible. */
export async function cleanupRunCache(options: {
  root: string;
  kind: "launchers" | "diagnostics";
  activePaths: string[];
  activeCommands?: string[];
  diskPressure?: boolean;
  dryRun?: boolean;
  now?: number;
}) {
  const root = path.resolve(options.root);
  const result = { root, deleted: [] as string[], planned: [] as string[], failures: [] as string[] };
  if (root === path.parse(root).root) throw new Error("拒绝清理磁盘根目录");
  try {
    if ((await lstat(root)).isSymbolicLink() || path.resolve(await realpath(root)) !== root) return result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw error;
  }
  const candidates = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()
      || (options.kind === "launchers" && !launcherName.test(entry.name))) continue;
    const directory = path.join(root, entry.name);
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) continue;
    candidates.push({ directory, info });
  }
  candidates.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs || a.directory.localeCompare(b.directory));
  const minimumAge = options.kind === "launchers" || options.diskPressure ? 2 * hour : 7 * 24 * hour;
  for (const candidate of candidates.slice(options.kind === "launchers" ? 2 : 0)) {
    const directory = candidate.directory;
    if ((options.now ?? Date.now()) - candidate.info.mtimeMs < minimumAge
      || options.activePaths.some(active => contains(directory, path.resolve(active)))
      || options.activeCommands?.some(command => command.toLowerCase().includes(directory.toLowerCase()))) continue;
    try {
      // Recheck identity and containment immediately before recursive deletion.
      const current = await lstat(directory);
      if (!current.isDirectory() || current.isSymbolicLink()
        || current.ino !== candidate.info.ino || current.dev !== candidate.info.dev
        || current.mtimeMs !== candidate.info.mtimeMs
        || path.dirname(directory) !== root
        || path.resolve(await realpath(root)) !== root
        || path.resolve(await realpath(directory)) !== directory) continue;
      result.planned.push(directory);
      if (!options.dryRun) {
        await rm(directory, { recursive: true, force: true });
        result.deleted.push(directory);
      }
    } catch (error) {
      result.failures.push(`${directory}: ${String(error)}`);
    }
  }
  return result;
}
