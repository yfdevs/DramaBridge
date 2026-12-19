import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type Database from "better-sqlite3";
import { migrateWechatMiniProgramDirectUploadTasks } from "../../electron/storage/wechat-miniprogram-drama/direct-upload-schema";

test("adds account columns to legacy queues without changing task order, status, resources or progress", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`CREATE TABLE wechat_miniprogram_direct_upload_tasks (
      id TEXT PRIMARY KEY, queue_order INTEGER, state TEXT, drama_name TEXT, share_text TEXT,
      upload_completed_count INTEGER, updated_at TEXT
    ); INSERT INTO wechat_miniprogram_direct_upload_tasks VALUES ('old', 9, 'queued', '原剧', '原全集链接', 3, '2026-12-01');`);
    migrateWechatMiniProgramDirectUploadTasks(database as unknown as Database.Database);
    migrateWechatMiniProgramDirectUploadTasks(database as unknown as Database.Database);
    const row = database.prepare("SELECT * FROM wechat_miniprogram_direct_upload_tasks WHERE id='old'").get();
    assert.deepEqual({ ...row }, { id: "old", queue_order: 9, state: "queued", drama_name: "原剧", share_text: "原全集链接",
      upload_completed_count: 3, updated_at: "2026-12-01", mini_program_id: null, mini_program_name: null, video_processing: null, split_seconds: null });
  } finally { database.close(); }
});
