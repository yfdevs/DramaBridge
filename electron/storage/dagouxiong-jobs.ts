import type Database from "better-sqlite3";
import type { safeStorage } from "electron";
import type { StudioJob } from "../../src/platforms/wechat-drama/service";

type Secrets = Pick<typeof safeStorage, "isEncryptionAvailable" | "encryptString" | "decryptString">;
type Entry = { job: StudioJob; shareText?: string; erasedFolder?: string };
type Row = { data: string; share: Buffer | null; erased_folder: string | null; saved_at: number };

export class StudioJobRepository {
  constructor(private readonly db: Database.Database, private readonly secrets: Secrets) {
    db.exec(`CREATE TABLE IF NOT EXISTS dagouxiong_jobs (
      position INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      data TEXT NOT NULL,
      share BLOB,
      erased_folder TEXT,
      saved_at INTEGER NOT NULL
    )`);
  }

  load() {
    const rows = this.db.prepare(
      "SELECT data, share, erased_folder, saved_at FROM dagouxiong_jobs ORDER BY position",
    ).all() as Row[];
    return rows.map(row => {
      const job: StudioJob = JSON.parse(row.data);
      let shareText: string | undefined;
      if (row.share && this.secrets.isEncryptionAvailable()) {
        try {
          shareText = this.secrets.decryptString(row.share);
        } catch {
          // A different OS user may be unable to decrypt a transferred database.
          // Keep the record visible. Never treat the download as a local job.
        }
      }
      return { job, shareText, erasedFolder: row.erased_folder ?? undefined, savedAt: row.saved_at };
    });
  }

  // A retry replaces the failed entry. Resuming moves the same id to the tail.
  append(entries: Entry[], replaceId?: string) {
    const insert = this.db.prepare(`INSERT INTO dagouxiong_jobs
      (id, data, share, erased_folder, saved_at) VALUES (?, ?, ?, ?, ?)`);
    this.db.transaction(() => {
      if (replaceId) this.db.prepare("DELETE FROM dagouxiong_jobs WHERE id = ?").run(replaceId);
      for (const { job, shareText, erasedFolder } of entries) {
        if (shareText && !this.secrets.isEncryptionAvailable())
          throw new Error("系统安全存储不可用，无法安全保存百度网盘链接");
        const encrypted = shareText ? this.secrets.encryptString(shareText) : null;
        insert.run(job.id, JSON.stringify(job), encrypted, erasedFolder ?? null, Date.now());
      }
    })();
  }

  update(job: StudioJob, erasedFolder?: string) {
    // Late progress from a removed task must never insert it again.
    this.db.prepare(`UPDATE dagouxiong_jobs SET data = ?, erased_folder = ?, saved_at = ?,
      share = CASE WHEN ? = 'complete' THEN NULL ELSE share END WHERE id = ?`)
      .run(JSON.stringify(job), erasedFolder ?? null, Date.now(), job.status, job.id);
  }

  remove(jobs: StudioJob[]) {
    const remove = this.db.prepare("DELETE FROM dagouxiong_jobs WHERE id = ?");
    this.db.transaction(() => {
      for (const job of jobs) remove.run(job.id);
    })();
  }
}
