import Database from "better-sqlite3";
import { statSync } from "node:fs";
import path from "node:path";
import { safeFileName } from "@dramabridge/file-utils";

// A stopped service still owns queued, paused and retryable downloads. Read
// the full queue, including rows older than the UI's 500-task window.
export function youtubeMaterialProtection(
  runDirectory: string,
  materialRoot: string,
  open = (file: string) => new Database(file, { readonly: true, fileMustExist: true, timeout: 100 }),
) {
  const file = path.join(runDirectory, "data", "queue.sqlite3");
  let db: Database.Database | undefined;
  let version: number | undefined;
  let paths = new Set<string>();
  return {
    paths() {
      if (!db) {
        if (!statSync(file, { throwIfNoEntry: false })) return paths;
        db = open(file);
      }
      const current = (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
      if (current === version) return paths;
      const rows = db.prepare(`
        SELECT local_path, json_extract(payload, '$.resourceName') AS name
        FROM tasks WHERE status NOT IN ('completed','deleted','cancelled')
      `).all() as { local_path: string | null; name: string }[];
      const next = new Set<string>();
      for (const row of rows) {
        if (row.local_path) next.add(row.local_path);
        // The download may have finished before the worker persisted local_path.
        if (row.name) next.add(path.join(materialRoot,
          safeFileName(row.name, { fallback: "百度网盘分享", replacement: "_" })));
      }
      paths = next;
      version = current;
      return paths;
    },
    close() { db?.close(); },
  };
}
