import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolioTable, startServer } from "@dramabridge/folio";
import { repairHeaders, repairRows } from "../../electron/platforms/pinduoduo-drama/repair-table";
import { processRepairQueue, RepairVideoError } from "../../electron/platforms/pinduoduo-drama/repair-queue";

test("连续改剧跳过已处理视频、逐条写回并在停止时释放当前记录", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdd-repair-queue-"));
  const server = await startServer({ dataDir: dir, host: "127.0.0.1", port: 0 });
  try {
    const doc = await server.drive.create({ kind: "sheet", name: "改剧" });
    const table = await FolioTable.open(server, doc.id, "改剧", repairHeaders);
    await table.client.appendRecords(table.worksheetId, ["已完成","待分析","待分析","待分析"].map((status, i) => ({
      视频ID: String(i + 1), 处理状态: status, 处理备注: "人工备注",
    })));
    const controller = new AbortController();
    const state = { running: true, message: "", completed: 0, failed: 0 };
    const ids: string[] = [];
    await processRepairQueue(table, controller.signal, state, async fields => {
      ids.push(fields["视频ID"]!);
      if (fields["视频ID"] === "2") throw new RepairVideoError("链接失效");
      if (fields["视频ID"] === "4") { controller.abort(); controller.signal.throwIfAborted(); }
      return "sample/report.md";
    });
    const rows = repairRows(await table.read()).map(r => r.fields);
    assert.deepEqual(ids, ["2","3","4"]);
    assert.deepEqual(rows.map(r => r["处理状态"]), ["已完成","处理失败","待修改","待分析"]);
    assert.match(rows[1]!["处理备注"]!, /链接失效/);
    assert.match(rows[2]!["分析与修改方案"]!, /report.md/);
    assert.equal(rows[3]!["处理备注"], "人工备注");
    assert.deepEqual([state.completed,state.failed],[1,1]);
  } finally { await server.stop(); await rm(dir,{recursive:true,force:true}); }
});

test("仅跑一条时，成功写回后停止领取", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdd-repair-once-"));
  const server = await startServer({ dataDir: dir, host: "127.0.0.1", port: 0 });
  try {
    const doc = await server.drive.create({ kind: "sheet", name: "改剧" });
    const table = await FolioTable.open(server, doc.id, "改剧", repairHeaders);
    await table.client.appendRecords(table.worksheetId, ["1", "2"].map(key => ({ 视频ID: key, 处理状态: "待分析" })));
    const committed: string[] = [];
    const state = { running: true, message: "", completed: 0, failed: 0 };
    await processRepairQueue(table, new AbortController().signal, state,
      async () => "report.md", { once: true, onCommit: key => committed.push(key) });
    assert.deepEqual(committed, ["1"]);
    assert.deepEqual(repairRows(await table.read()).map(r => r.fields["处理状态"]), ["待修改", "待分析"]);
    await table.client.appendRecords(table.worksheetId, [{ 视频ID: "3", 处理状态: "待分析" }]);
    await processRepairQueue(table, new AbortController().signal, state,
      async fields => { assert.equal(fields["视频ID"], "3"); return "third/report.md"; },
      { key: "3", once: true, onCommit: key => committed.push(key) });
    await processRepairQueue(table, new AbortController().signal, state,
      async () => { throw new Error("已分析的作品被重复领取"); }, { key: "3", once: true });
    assert.deepEqual(committed, ["1", "3"]);
    assert.equal(state.completed, 2);
    assert.deepEqual(repairRows(await table.read()).map(r => r.fields["处理状态"]), ["待修改", "待分析", "待修改"]);
  } finally { await server.stop(); await rm(dir, { recursive: true, force: true }); }
});
