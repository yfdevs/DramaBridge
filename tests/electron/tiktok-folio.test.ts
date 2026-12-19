import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FolioTable, startServer } from "@dramabridge/folio";
import {
  configureTransferTable,
  readTransferTable,
  readTiktokTasks,
  transferHeaders,
  openTiktokRecreationTable,
} from "../../electron/platforms/tiktok-drama/folio-template";
import { FeishuTaskRunner } from "../../electron/integrations/feishu/task-runner";
import type { RecreationTask } from "../../src/platforms/feishu/task-types";

test("TikTok migrates failure notes, resets cleared failures and preserves concurrent notes during writeback", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "tiktok-folio-"));
  const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
  try {
    const doc = await server.drive.create({ kind: "sheet", name: "TikTok 转存" });
    const table = await FolioTable.open(server, doc.id, doc.name, [
      "剧名",
      "集数",
      "原百度链接",
      "单层文件夹链接",
      "处理信息",
      "备注",
    ]);
    await table.client.appendRecords(table.worksheetId, [
      {
        剧名: "测试剧",
        集数: "2",
        原百度链接: "https://pan.baidu.com/s/test",
        处理信息: "旧失败原因",
        备注: "用户备注",
      },
    ]);
    const editor = await server.drive.openWorkbook(doc.id);
    await configureTransferTable(table);
    const migrated = await table.read();
    assert.deepEqual(migrated.rows[0].values.slice(4), ["失败", "用户备注\n旧失败原因"]);
    const rule = (await editor.getWorksheet(table.worksheetId)).worksheet.validations?.find(
      (rule) => rule.left === 4,
    );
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
      url: doc.id,
      sheet: doc.name,
      pollSeconds: 0.02,
      resultColumn: "单层文件夹链接",
      statusColumn: "状态",
      episodeRatio: 1,
      plainLink: true,
      includeVersions: false,
      tables: {
        read: () => readTransferTable(table),
        writeCells: async (snapshot, row, cells) => {
          if (injectEdit && cells.some((cell) => cell.value === result)) {
            injectEdit = false;
            await editor.updateRecords(table.worksheetId, [
              { rowNumber: row, values: { 备注: "用户刚更新" } },
            ]);
          }
          await table.writeCells(snapshot, row, cells);
        },
      },
      journal: {
        get: (key) => tasks.get(key),
        save: (task) => tasks.set(task.id, structuredClone(task)),
      },
      transfer: async () => {
        transfers++;
        if (transfers === 1) throw new Error("网盘超时");
        return { path: "/test", shareUrl: result };
      },
      changed: () => {},
    });
    runner.start();
    try {
      const failureDeadline = Date.now() + 5000;
      while (!runner.status().failed && Date.now() < failureDeadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual((await readTransferTable(table)).rows[0].values.slice(4), [
        "失败",
        "失败：网盘超时",
      ]);
      await editor.updateRecords(table.worksheetId, [{ rowNumber, values: { 备注: "" } }]);
      const deadline = Date.now() + 5000;
      while (!runner.status().completed && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(runner.status().completed, 1, runner.status().error);
      assert.equal(transfers, 2);
      assert.deepEqual((await table.read()).rows[0].values.slice(3), [
        result,
        "已完成",
        "用户刚更新",
      ]);
    } finally {
      await runner.stop();
    }
  } finally {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("TikTok preserves the legacy 100% rows and isolates both recreation tables", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "tiktok-modes-"));
  const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
  try {
    const doc = await server.drive.create({ kind: "sheet", name: "TikTok 转存" });
    const original = await FolioTable.open(server, doc.id, doc.name, [
      "剧名",
      "集数",
      "原百度链接",
      "单层文件夹链接",
      "状态",
      "备注",
    ]);
    await original.client.appendRecords(original.worksheetId, [
      { 剧名: "同名剧", 集数: "81", 原百度链接: "https://pan.baidu.com/s/test", 备注: "保留备注" },
    ]);
    const before = await original.read();
    const full = await openTiktokRecreationTable(server, "100");
    const partial = await openTiktokRecreationTable(server, "60");
    assert.deepEqual((await full.read()).headers, transferHeaders);
    assert.deepEqual((await partial.read()).headers, [...transferHeaders, "语种"]);
    assert.equal(full.documentId, original.documentId);
    assert.equal(full.worksheetId, original.worksheetId);
    assert.equal((await full.read()).rows[0].id, before.rows[0].id);
    assert.equal((await full.client.listWorksheets()).worksheets.length, 1);
    assert.notEqual(partial.documentId, full.documentId);
    assert.equal((await partial.read()).rows.length, 0);
    assert.equal((await openTiktokRecreationTable(server, "100")).documentId, full.documentId);
    assert.equal((await openTiktokRecreationTable(server, "60")).documentId, partial.documentId);
    await partial.client.appendRecords(partial.worksheetId, [
      { 剧名: "同名剧", 集数: "81", 原百度链接: "https://pan.baidu.com/s/test", 语种: "英语" },
    ]);
    const tasks = new Map<string, RecreationTask>();
    const calls: string[] = [];
    const runners = [full, partial].map(
      (table, index) =>
        new FeishuTaskRunner({
          url: "",
          sheet: "",
          pollSeconds: 0.02,
          resultColumn: "单层文件夹链接",
          statusColumn: "状态",
          episodeRatio: index ? 0.6 : 1,
          plainLink: true,
          includeVersions: false,
          tables: {
            read: () => readTiktokTasks(table, index ? "60" : "100"),
            writeCells: (snapshot, row, cells) => table.writeCells(snapshot, row, cells),
          },
          journal: {
            get: (key) => tasks.get(key),
            save: (task) => tasks.set(task.id, structuredClone(task)),
          },
          transfer: async (input) => {
            assert.equal(input.episodeCount, 81);
            assert.equal(input.versionTitle, index ? "同名剧-英语" : "同名剧");
            calls.push(table.documentId);
            return { path: "/test", shareUrl: `https://pan.baidu.com/s/result${index}` };
          },
          changed: () => {},
        }),
    );
    runners.forEach((runner) => runner.start());
    try {
      const deadline = Date.now() + 5000;
      while (runners.some((runner) => !runner.status().completed) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(
        runners.map((runner) => runner.status().completed),
        [1, 1],
      );
      assert.equal(calls.length, 2);
      assert.deepEqual(
        [...tasks.values()].map((task) => task.downloadCount).sort((a, b) => a - b),
        [49, 81],
      );
      assert.deepEqual((await full.read()).rows[0].values.slice(3), [
        "https://pan.baidu.com/s/result0",
        "已完成",
        "保留备注",
      ]);
      assert.deepEqual((await partial.read()).rows[0].values.slice(3), [
        "https://pan.baidu.com/s/result1",
        "已完成",
        "",
        "英语",
      ]);
    } finally {
      await Promise.all(runners.map((runner) => runner.stop()));
    }
  } finally {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("existing TikTok 60% sheets gain one strict dropdown and wait for a language", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "tiktok-lang-"));
  const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
  try {
    const doc = await server.drive.create({ kind: "sheet", name: "TikTok 二创 60%" });
    const old = await FolioTable.open(server, doc.id, doc.name, transferHeaders);
    await old.client.appendRecords(old.worksheetId, [
      { 剧名: "原剧", 集数: "10", 原百度链接: "https://pan.baidu.com/s/test", 备注: "保留" },
    ]);
    await openTiktokRecreationTable(server, "60", doc.id);
    const table = await openTiktokRecreationTable(server, "60", doc.id);
    assert.deepEqual((await table.read()).headers, [...transferHeaders, "语种"]);
    const rules = (await table.client.getWorksheet(table.worksheetId)).worksheet.validations?.filter(r => r.left === 6);
    assert.equal(rules?.length, 1);
    assert.equal(rules?.[0].strict, true);
    assert.ok(rules?.[0].options?.includes("西班牙语"));
    assert.equal((await readTiktokTasks(table, "60")).rows.length, 0);
    await table.client.updateRecords(table.worksheetId, [{ rowNumber: 2, values: { 语种: "西班牙语" } }]);
    assert.equal((await readTiktokTasks(table, "60")).rows[0].values[0], "原剧-西班牙语");
    const row = (await table.read()).rows[0];
    assert.equal(row.values[0], "原剧");
    assert.equal(row.values[5], "保留");
  } finally {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
