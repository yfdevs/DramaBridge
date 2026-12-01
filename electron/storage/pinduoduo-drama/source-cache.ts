import type Database from "better-sqlite3";
import type { PinduoduoSourceCache } from "../../platforms/pinduoduo-drama/source-table";

/** Source data only; app settings continue to live in electron-store. */
export class PinduoduoSourceCacheRepository {
  constructor(private database: Database.Database) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS pinduoduo_source_snapshots (source_key TEXT PRIMARY KEY, fetched_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS pinduoduo_source_links (
        source_key TEXT NOT NULL, title TEXT NOT NULL, source_row INTEGER NOT NULL, share_text TEXT NOT NULL,
        PRIMARY KEY (source_key, title, source_row)
      );
    `);
  }
  load(key: string): PinduoduoSourceCache | undefined {
    return this.database.transaction(() => {
      const snapshot = this.database.prepare("SELECT fetched_at FROM pinduoduo_source_snapshots WHERE source_key = ?").get(key) as { fetched_at: number } | undefined;
      if (!snapshot) return;
      const rows = this.database.prepare("SELECT title, source_row, share_text FROM pinduoduo_source_links WHERE source_key = ? ORDER BY source_row").all(key) as Array<{ title: string; source_row: number; share_text: string }>;
      const index = new Map<string, PinduoduoSourceCache["entries"][number][1]>();
      for (const row of rows) {
        const entries = index.get(row.title) ?? [];
        entries.push({ number: row.source_row, shareText: row.share_text });
        index.set(row.title, entries);
      }
      return { key, at: snapshot.fetched_at, entries: [...index] };
    })();
  }
  save(snapshot: PinduoduoSourceCache) {
    this.database.transaction(() => {
      this.database.prepare("DELETE FROM pinduoduo_source_links WHERE source_key = ?").run(snapshot.key);
      const insert = this.database.prepare("INSERT INTO pinduoduo_source_links (source_key, title, source_row, share_text) VALUES (?, ?, ?, ?)");
      for (const [title, rows] of snapshot.entries) for (const row of rows) insert.run(snapshot.key, title, row.number, row.shareText);
      this.database.prepare("INSERT INTO pinduoduo_source_snapshots (source_key, fetched_at) VALUES (?, ?) ON CONFLICT(source_key) DO UPDATE SET fetched_at = excluded.fetched_at").run(snapshot.key, snapshot.at);
    })();
  }
}
