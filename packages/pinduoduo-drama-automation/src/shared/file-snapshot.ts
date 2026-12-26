import { readFile, stat } from "node:fs/promises";

// Derived in-memory data only. The journal remains the source of truth.
// Never reuse a snapshot after a replacement, append, truncation or rewrite.
export function fileSnapshotReader<T>(parse: (text: string) => T | Promise<T>, limit = 128) {
  const cache = new Map<string, { stamp: string; value: T }>();
  const pending = new Map<string, { stamp: string; result: Promise<T> }>();
  const stamp = async (file: string) => {
    const info = await stat(file, { bigint: true });
    return [info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs, info.ctimeNs].join(":");
  };
  return async (file: string): Promise<T> => {
    let version: string;
    try { version = await stamp(file); }
    catch (error) {
      cache.delete(file);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return parse("");
      throw error;
    }
    const previous = cache.get(file);
    if (previous?.stamp === version) {
      cache.delete(file);
      cache.set(file, previous);
      return structuredClone(previous.value);
    }
    const active = pending.get(file);
    if (active?.stamp === version) return structuredClone(await active.result);
    const result = (async () => {
      const value = await parse(await readFile(file, "utf8"));
      // A concurrent append must be read on the next call, not hidden by cache.
      if (await stamp(file) === version) {
        cache.set(file, { stamp: version, value });
        while (cache.size > limit) cache.delete(cache.keys().next().value!);
      }
      return value;
    })();
    const request = { stamp: version, result };
    pending.set(file, request);
    try { return structuredClone(await result); }
    finally { if (pending.get(file) === request) pending.delete(file); }
  };
}
