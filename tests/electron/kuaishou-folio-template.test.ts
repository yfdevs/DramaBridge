import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FolioTable, startServer } from "../../packages/folio/src/index";
import { configureKuaishouSyncTable } from "../../electron/platforms/kuaishou-drama/folio-template";

test("Kuaishou Folio template has wide columns and real account dropdowns, preserving existing data", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "kuaishou-folio-template-"));
  const server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
  try {
    const doc = await server.drive.create({ kind: "sheet", name: "快手账号同步" });
    const headers = ["剧名", "来源账号", "同步账号", "同步状态", "备注"];
    const table = await FolioTable.open(server, doc.id, doc.name, headers);
    await table.client.appendRecords(table.worksheetId, [{ 剧名: "测试剧", 来源账号: "来源账号一", 同步账号: "目标账号二", 同步状态: "未同步", 备注: "保留备注" }]);
    const accounts = [{ accountId: "a", accountName: "来源账号一" }, { accountId: "b", accountName: "目标账号二" }];
    await configureKuaishouSyncTable(table, accounts);
    await configureKuaishouSyncTable(table, accounts);
    const sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
    assert.equal(sheet.frozenRows, 1);
    assert.deepEqual(sheet.columns.slice(0, 5).map(column => (column as { size?: number }).size), [240, 200, 320, 160, 360]);
    assert.deepEqual(sheet.validations?.find(rule => rule.id.endsWith("status"))?.options, ["未同步", "已同步", "同步失败"]);
    assert.equal(sheet.validations?.find(rule => rule.id.endsWith("status"))?.optionColors?.已同步, "#fed4a4");
    assert.equal(sheet.validations?.find(rule => rule.id.endsWith("targets"))?.options?.length, 12);
    assert.deepEqual(sheet.validations?.find(rule => rule.id.endsWith("source"))?.options, accounts.map(account => account.accountName));
    assert.equal(sheet.validations?.find(rule => rule.id.endsWith("targets"))?.multiple, true);
    assert.equal(sheet.validations?.length, 3);
    const snapshot = await table.read();
    assert.deepEqual(snapshot.headers, headers);
    assert.deepEqual(snapshot.rows[0]?.values, ["测试剧", "来源账号一", "目标账号二", "未同步", "保留备注"]);
    assert.equal(snapshot.headers.includes("完成进度"), false);
  } finally { await server.stop(); await rm(dataDir, { recursive: true, force: true }); }
});
