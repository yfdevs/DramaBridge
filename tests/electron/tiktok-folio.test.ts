import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FolioTable, startServer } from "@dramabridge/folio";
import { configureTransferTable, readTransferTable } from "../../electron/platforms/tiktok-drama/folio-template";
import { FeishuTaskRunner } from "../../electron/integrations/feishu/task-runner";
import type { RecreationTask } from "../../src/platforms/feishu/task-types";

test("TikTok migrates failure notes, resets cleared failures and preserves concurrent notes during writeback", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "tiktok-folio-"));
  const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
  try {
    const doc = await server.drive.create({ kind: "sheet", name: "TikTok 转存" });
    const table = await FolioTable.open(server, doc.id, doc.name, ["剧名", "集数", "原百度链接", "单层文件夹链接", "处理信息", "备注"]);
    await table.client.appendRecords(table.worksheetId, [{ 剧名: "测试剧", 集数: "2", 原百度链接: "https://pan.baidu.com/s/test", 处理信息: "旧失败原因", 备注: "用户备注" }]);
    const editor = await server.drive.openWorkbook(doc.id);
    await configureTransferTable(table);
    const migrated = await table.read();
    assert.deepEqual(migrated.rows[0].values.slice(4), ["失败", "用户备注\n旧失败原因"]);
    const rule = (await editor.getWorksheet(table.worksheetId)).worksheet.validations?.find(rule => rule.left === 4);
    assert.deepEqual(rule?.options, ["待处理", "处理中", "已完成", "失败"]);
    assert.equal(rule?.showColors, true);
    const rowNumber = migrated.rows[0].number;
    await editor.updateRecords(table.worksheetId, [{ rowNumber, values: { 备注: "" } }]);
    assert.equal((await readTransferTable(table)).rows[0].values[4], "待处理");
    const tasks = new Map<string, RecreationTask>();
    let transfers = 0;
    let injectEdit = true;
    const result = "https://pan.baidu.com/s/result";
    const runner = new FeishuTaskRunner({
      url: doc.id, sheet: doc.name, pollSeconds: 0.02, resultColumn: "单层文件夹链接", statusColumn: "状态",
      episodeRatio: 1, plainLink: true, includeVersions: false,
      tables: {
        read: () => readTransferTable(table),
        writeCells: async (snapshot, row, cells) => {
          if (injectEdit && cells.some(cell => cell.value === result)) {
            injectEdit = false;
            await editor.updateRecords(table.worksheetId, [{ rowNumber: row, values: { 备注: "用户刚更新" } }]);
          }
          await table.writeCells(snapshot, row, cells);
        },
      },
      journal: { get: key => tasks.get(key), save: task => tasks.set(task.id, structuredClone(task)) },
      transfer: async () => { transfers++; if (transfers === 1) throw new Error("网盘超时"); return { path: "/test", shareUrl: result }; },
      changed: () => {},
    });
    runner.start();
    try {
      const failureDeadline = Date.now() + 5000;
      while (!runner.status().failed && Date.now() < failureDeadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.deepEqual((await readTransferTable(table)).rows[0].values.slice(4), ["失败", "失败：网盘超时"]);
      await editor.updateRecords(table.worksheetId, [{ rowNumber, values: { 备注: "" } }]);
      const deadline = Date.now() + 5000;
      while (!runner.status().completed && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(runner.status().completed, 1, runner.status().error);
      assert.equal(transfers, 2);
      assert.deepEqual((await table.read()).rows[0].values.slice(3), [result, "已完成", "用户刚更新"]);
    } finally {
      await runner.stop();
    }
  } finally {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
