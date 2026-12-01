import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolioTable, startServer } from "../src/index.js";

test("installed SDK serves editor, persists records and rejects stale collaborative writes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "dramabridge-folio-"));
  let server = await startServer({ dataDir, host: "127.0.0.1", port: 0, guestNameFromIp: true });
  try {
    const guest = await (await fetch(`${server.baseUrl}/api/guest-name`, { headers: { "X-Forwarded-For": "1.2.3.4" } })).json() as { name: string };
    assert.equal(guest.name, "127.0.0.1");
    const doc = await server.drive.create({ kind: "sheet", name: "快手账号同步" });
    const headers = ["剧名", "来源账号", "同步账号", "同步状态", "备注"];
    let table = await FolioTable.open(server, doc.id, doc.name, headers);
    assert.deepEqual((await table.read()).headers, headers);
    assert.match(await (await fetch(`${server.baseUrl}/sheets/${doc.id}`)).text(), /<html/);
    await table.client.appendRecords(table.worksheetId, [{ 剧名: "测试短剧", 来源账号: "来源一", 同步账号: "目标一", 同步状态: "未同步" }]);
    const stale = await table.read();
    assert.equal(stale.rows.length, 1);
    await table.client.updateRecords(table.worksheetId, [{ rowNumber: stale.rows[0]!.number, values: { 备注: "同事刚刚编辑" } }]);
    await assert.rejects(table.writeCells(stale, stale.rows[0]!.number, [{ column: 3, value: "已同步" }]));
    const fresh = await table.read();
    assert.equal(fresh.rows[0]!.values[3], "未同步");
    await table.writeCells(fresh, fresh.rows[0]!.number, [{ column: 3, value: "已同步" }]);
    const rowId = fresh.rows[0]!.id;
    await server.stop();
    server = await startServer({ dataDir, host: "127.0.0.1", port: 0 });
    table = await FolioTable.open(server, doc.id, doc.name, headers);
    const restored = await table.read();
    assert.equal(restored.rows[0]!.values[3], "已同步");
    assert.equal(restored.rows[0]!.values[4], "同事刚刚编辑");
    assert.equal(restored.rows[0]!.id, rowId);
    assert.deepEqual(restored.headers, headers);
  } finally {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
