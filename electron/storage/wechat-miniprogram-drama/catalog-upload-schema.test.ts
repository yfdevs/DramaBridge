import assert from "node:assert/strict"
import test from "node:test"
import Database from "better-sqlite3"

import { migrateWechatMiniProgramCatalogUploadTasks } from "./catalog-upload-schema"

test("catalog upload migration clears legacy jobs and keeps only version 3 audit-passed dramas", () => {
  const database = new Database(":memory:")
  try {
    migrateWechatMiniProgramCatalogUploadTasks(database)
    const columns = database.prepare(
      "PRAGMA table_info(wechat_miniprogram_catalog_upload_tasks)",
    ).all() as Array<{ name: string }>
    assert.ok(columns.some((column) => column.name === "drama_description"))
    const insert = database.prepare(`
      INSERT INTO wechat_miniprogram_catalog_upload_tasks (
        id, mini_app_id, drama_id, drama_name, episode_count, audit_status, state,
        target_episode_count, workflow_version, created_at, updated_at
      ) VALUES (
        @id, @miniAppId, @dramaId, @dramaName, 10, @auditStatus, 'discovered',
        @targetEpisodeCount, @workflowVersion,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      )
    `)
    insert.run({ id: "approved", miniAppId: "wx-a", dramaId: 1, dramaName: "审核通过", auditStatus: 3, targetEpisodeCount: 4, workflowVersion: 3 })
    insert.run({ id: "rejected", miniAppId: "wx-a", dramaId: 2, dramaName: "审核不通过", auditStatus: 2, targetEpisodeCount: 4, workflowVersion: 3 })
    insert.run({ id: "legacy", miniAppId: "wx-a", dramaId: 3, dramaName: "旧数据", auditStatus: 3, targetEpisodeCount: 5, workflowVersion: 2 })

    migrateWechatMiniProgramCatalogUploadTasks(database)

    const rows = database.prepare(`
      SELECT id, audit_status AS auditStatus
      FROM wechat_miniprogram_catalog_upload_tasks
      ORDER BY drama_id
    `).all()
    assert.deepEqual(rows, [{ id: "approved", auditStatus: 3 }])
  } finally {
    database.close()
  }
})

test("catalog upload migration scopes legacy tasks to the former default mini app", () => {
  const database = new Database(":memory:")
  try {
    database.exec(`
      CREATE TABLE wechat_miniprogram_catalog_upload_tasks (
        id TEXT PRIMARY KEY,
        drama_id INTEGER NOT NULL UNIQUE,
        wx_drama_id INTEGER,
        drama_name TEXT NOT NULL,
        drama_description TEXT,
        episode_count INTEGER NOT NULL,
        baidu_netdisk_url TEXT,
        has_first_four_episodes INTEGER NOT NULL DEFAULT 0,
        has_cover INTEGER NOT NULL DEFAULT 0,
        lifecycle_status TEXT,
        audit_status INTEGER,
        expected_publish_status TEXT,
        actual_publish_status TEXT,
        operation_status TEXT,
        state TEXT NOT NULL,
        target_episode_count INTEGER NOT NULL,
        uploaded_episode_count INTEGER NOT NULL DEFAULT 0,
        episode_statuses_json TEXT NOT NULL DEFAULT '[]',
        cover_status TEXT NOT NULL DEFAULT 'pending',
        cover_material_id TEXT,
        cover_file_name TEXT,
        cover_error TEXT,
        workflow_version INTEGER NOT NULL DEFAULT 1,
        local_path TEXT,
        error TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      INSERT INTO wechat_miniprogram_catalog_upload_tasks (
        id, drama_id, drama_name, episode_count, audit_status, state,
        target_episode_count, workflow_version, created_at, updated_at
      ) VALUES (
        'legacy-task', 7, '旧任务', 10, 3, 'completed',
        4, 3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      );
      CREATE INDEX idx_wechat_miniprogram_catalog_upload_state
        ON wechat_miniprogram_catalog_upload_tasks(state, updated_at);
    `)

    migrateWechatMiniProgramCatalogUploadTasks(database)

    const rows = database.prepare(`
      SELECT id, mini_app_id AS miniAppId
      FROM wechat_miniprogram_catalog_upload_tasks
    `).all()
    assert.deepEqual(rows, [{ id: "legacy-task", miniAppId: "wx562af8b2d0dfbd58" }])

    database.prepare(`
      INSERT INTO wechat_miniprogram_catalog_upload_tasks (
        id, mini_app_id, drama_id, drama_name, episode_count, audit_status, state,
        target_episode_count, workflow_version, created_at, updated_at
      ) VALUES (
        'same-drama-other-app', 'wx-b', 7, '另一小程序同名ID', 10, 3, 'completed',
        4, 3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      )
    `).run()
    assert.equal(
      (database.prepare("SELECT count(*) AS count FROM wechat_miniprogram_catalog_upload_tasks").get() as { count: number }).count,
      2,
    )
  } finally {
    database.close()
  }
})
