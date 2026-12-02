import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolioTable, startServer } from "../../packages/folio/src/index";
import { configureRepairTable, editRepairRecord, repairHeaders, repairRows, orderRepairColumns, upsertRepairVideos } from "../../electron/platforms/pinduoduo-drama/repair-table";
import { pinduoduoRepairKey, pinduoduoRepairProblemTypes, rejectionTags, rejectedVideoPageSchema, repairEpisodeTitle, matchRepairEpisode, type PinduoduoRepairVideo } from "../../packages/pinduoduo-drama-automation/src/repair/records";

test("problem types follow exactly the six reference categories and never turn raw reasons into types", () => {
  assert.deepEqual(pinduoduoRepairProblemTypes, ["不良导向", "第三方信息", "违反法律法规", "低质制作", "画面拼接", "疑似违规"]);
  assert.deepEqual(rejectionTags("内容涉及画面拼接不流畅、剪辑混乱等问题，请尝试修改后上传"), ["画面拼接"]);
  for (const type of pinduoduoRepairProblemTypes) assert.deepEqual(rejectionTags(`内容涉及${type}等问题，请尝试修改后上传`), [type]);
  assert.deepEqual(rejectionTags("内容涉及第三方信息、低质制作等问题，请尝试修改后上传"), ["第三方信息", "低质制作"]);
  assert.deepEqual(rejectionTags("平台新增审核问题，请尝试修改后上传"), []);
  assert.deepEqual(rejectionTags("原因：因涉及发布违反法律法规或协议规则等规定，发布失败。"), ["违反法律法规"]);
});

const video: PinduoduoRepairVideo = { feedId: "7059629232996791535", creatorUid: "7735796497358", subjectName: "明星说", dramaTitle: "测试短剧", episodeNumber: 22, episodeCount: 71, desc: "测试短剧 - 第22集", status: 300, memo: "内容涉及画面拼接不流畅、剪辑混乱等问题", mediaUrl: "https://video4-e.pddpic.com/test.mp4?t=1", publishTime: 1796025724468, collectedAt: "2026-12-01T06:00:00.000Z" };
test("grows a full worksheet before appending problem videos", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pinduoduo-repair-capacity-"));
  const server = await startServer({dataDir:directory,host:"127.0.0.1",port:0});
  try {
    const doc = await server.drive.create({kind:"sheet",name:"扩行测试"});
    const table = await FolioTable.open(server,doc.id,doc.name,repairHeaders);
    const sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
    const count = sheet.rows.length + 3;
    const videos = Array.from({length:count},(_,i)=>({...video,feedId:String(7000000000000000000n+BigInt(i))}));
    assert.equal((await upsertRepairVideos(table,videos)).added,count);
    assert.equal(repairRows(await table.read()).length,count);
    assert.ok((await table.client.getWorksheet(table.worksheetId)).worksheet.rows.length>=count+1);
  } finally {await server.stop();await rm(directory,{recursive:true,force:true});}
});
test("rejects numeric feed IDs and never guesses an ambiguous trailing episode number", () => {
  assert.equal(pinduoduoRepairKey(video.feedId), video.feedId);
  assert.throws(() => rejectedVideoPageSchema.parse({ success: true, result: { total: 1, feeds: [{ ...video, feedId: Number(video.feedId) }] } }));
  assert.deepEqual(repairEpisodeTitle("测试短剧 - 第22集"), { drama: "测试短剧", episode: "22" });
  assert.deepEqual(repairEpisodeTitle("一碗面，十八年63"), { drama: "", episode: "" });
  assert.deepEqual(matchRepairEpisode("一碗面，十八年63", [{ id: "1", title: "一碗面，十八年", episodes: 71 }]), { dramaTitle: "一碗面，十八年", episodeNumber: 63, episodeCount: 71 });
});
test("Folio uses the video ID alone, preserves human work, adds tags, and stores real dates", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pinduoduo-repair-"));
  const server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
  try {
    const doc = await server.drive.create({ kind: "sheet", name: "拼多多改剧测试" });
    const table = await FolioTable.open(server, doc.id, doc.name, repairHeaders);
    await configureRepairTable(table);
    await table.client.appendRecords(table.worksheetId, [{ 视频ID: "9000000000000000001", 原因类型: "画面拼接不流畅\n剪辑混乱", 拒绝原因: "原始拒绝原因", 处理备注: "保留人工备注" }]);
    await configureRepairTable(table);
    const migrated = repairRows(await table.read())[0]!;
    assert.equal(migrated.fields["审核是否通过"], "未核实");
    assert.equal(migrated.fields["原因类型"], "画面拼接");
    assert.equal(migrated.fields["拒绝原因"], "原始拒绝原因");
    assert.equal(migrated.fields["处理备注"], "保留人工备注");
    await table.client.clearValues(table.worksheetId, "A2:P2");
    assert.deepEqual(await upsertRepairVideos(table, [video]), { added: 1, updated: 0 });
    const key = pinduoduoRepairKey(video.feedId);
    await editRepairRecord(table, key, { 处理状态: "修改中", 分析与修改方案: "保留对白并重剪跳切", 处理备注: "手工填写" });
    await upsertRepairVideos(table, [{ ...video, dramaAuditStatus: "审核通过", videoStatus: "已失效", memo: "内容疑似存在不良导向", mediaUrl: "https://video4-e.pddpic.com/test.mp4?t=2", collectedAt: "2026-12-01T07:00:00.000Z" }]);
    let rows = repairRows(await table.read());
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.fields["视频ID"], video.feedId);
    assert.equal(rows[0]!.fields["处理状态"], "修改中");
    assert.equal(rows[0]!.fields["分析与修改方案"], "保留对白并重剪跳切");
    assert.equal(rows[0]!.fields["处理备注"], "手工填写");
    assert.equal(rows[0]!.fields["拒绝原因"], "内容疑似存在不良导向");
    assert.equal(rows[0]!.fields["归属主体"], "明星说");
    assert.equal(rows[0]!.fields["审核是否通过"], "审核通过");
    assert.equal(rows[0]!.fields["视频状态"], "已失效");
    assert.equal(rows[0]!.fields["剧名"], "测试短剧");
    assert.equal(rows[0]!.fields["总集数"], "71");
    assert.ok(Number(rows[0]!.fields["发布时间"]) > 40000);
    const worksheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
    const dateColumn = worksheet.columns[(await table.read()).headers.indexOf("发布时间")]!.id;
    assert.equal(worksheet.cells.find(cell => cell.rowId === rows[0]!.id && cell.columnId === dateColumn)?.style.numFmt, "yyyy-mm-dd hh:mm:ss");
    const tags = worksheet.validations?.find(rule => rule.id === "pinduoduo-repair-reason-tags");
    assert.equal(tags?.multiple, true);
    assert.ok(tags?.options?.includes("不良导向"));
    assert.ok(tags?.options?.includes("画面拼接"));
    assert.equal(tags?.options?.includes("剪辑混乱"), false);
    await assert.rejects(editRepairRecord(table, key, { 视频ID: "123" }), /只能编辑/);
    await upsertRepairVideos(table, [{ ...video, creatorUid: "1234567890" }]);
    rows = repairRows(await table.read()); assert.equal(rows.length, 1, "a changed creator does not create a second video ID");
    await upsertRepairVideos(table, [{ ...video, mediaUrl: undefined }]);
    assert.equal(repairRows(await table.read())[0]!.fields["视频链接"], video.mediaUrl);
    assert.equal(repairRows(await table.read())[0]!.fields["审核是否通过"], "审核通过");
    await upsertRepairVideos(table, [{ ...video, memo: "平台新增的审核问题，请尝试修改后上传" }]);
    assert.deepEqual(repairRows(await table.read())[0]!.fields["原因类型"], "");
    assert.equal(repairRows(await table.read())[0]!.fields["拒绝原因"], "平台新增的审核问题，请尝试修改后上传");
    assert.deepEqual((await table.client.getWorksheet(table.worksheetId)).worksheet.validations?.find(rule => rule.id === "pinduoduo-repair-reason-tags")?.options, [...pinduoduoRepairProblemTypes]);
    await table.client.appendRecords(table.worksheetId, [{ ...rows[0]!.fields }]);
    await assert.rejects(upsertRepairVideos(table, [video]), /重复主键/);
  } finally { await server.stop(); await rm(directory, { recursive: true, force: true }); }
});

test("compacts the old template without losing video IDs, plans, or processing state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pinduoduo-repair-migration-"));
  const server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
  try {
    const doc = await server.drive.create({ kind: "sheet", name: "旧版改剧模板" });
    const table = await FolioTable.open(server, doc.id, doc.name, repairHeaders);
    const sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
    await table.client.updateStructure(table.worksheetId, { op: "insert_col", index: sheet.columns.length, count: 3 });
    const legacy = ["记录主键", "创作者UID", "视频ID", "来源账号", "创作者", "视频标题", "剧名", "集数", "平台状态", "拒绝原因", "原因分类", "平台状态码", "发布时间", "视频链接", "封面链接", "后台地址", "首次采集时间", "最后采集时间", "原因指纹", "原因变更时间", "处理状态", "负责人", "优先级", "AI定位结果", "修改方案", "修复文件", "补传视频ID", "处理备注", "本地视频文件"];
    await table.client.writeValues(table.worksheetId, "A1", [legacy]);
    await table.client.appendRecords(table.worksheetId, [{ 记录主键: `pinduoduo:${video.creatorUid}:${video.feedId}`, 创作者UID: video.creatorUid, 视频ID: video.feedId, 视频标题: video.desc, 处理状态: "修改中", AI定位结果: "第12秒音画错位", 修改方案: "重新对齐音轨", 修复文件: "D:/修复.mp4", 补传视频ID: "7059629232996791599", 处理备注: "保留备注" }]);
    const oldId = (await table.read()).rows[0]!.id;
    await configureRepairTable(table);
    await configureRepairTable(table);
    const snapshot = await table.read();
    assert.deepEqual(snapshot.headers, repairHeaders);
    const row = repairRows(snapshot)[0]!;
    assert.equal(row.id, oldId);
    assert.equal(row.fields["视频ID"], video.feedId);
    assert.equal(row.fields["分析与修改方案"], "第12秒音画错位\n\n修改方案：重新对齐音轨");
    assert.equal(row.fields["处理状态"], "修改中");
    assert.equal(row.fields["补传视频ID"], "7059629232996791599");
    assert.equal(row.fields["处理备注"], "保留备注");
  } finally { await server.stop(); await rm(directory, { recursive: true, force: true }); }
});


test("reorders a populated Folio table while preserving styles, tags, widths and custom notes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pinduoduo-repair-order-"));
  const server = await startServer({ dataDir: directory, host: "127.0.0.1", port: 0 });
  try {
    const doc = await server.drive.create({ kind: "sheet", name: "列排序" });
    const old = [...repairHeaders].reverse().concat("自定义备注");
    const table = await FolioTable.open(server, doc.id, doc.name, old);
    await table.client.appendRecords(table.worksheetId, [{ 视频ID: video.feedId, 处理备注: "人工备注", 发布时间: "46356.5", 原因类型: "剪辑混乱", 自定义备注: "保留" }]);
    const col = (header: string) => String.fromCharCode(65 + old.indexOf(header));
    await table.client.writeCells(table.worksheetId, [
      { address: `${col("发布时间")}2`, stylePatch: {numFmt: "yyyy-mm-dd hh:mm:ss", bg: "#ffe0c2"} },
      { address: `${col("视频ID")}2`, stylePatch: {numFmt: "@"} },
    ]);
    await table.client.updateStructure(table.worksheetId, {op: "resize_col", index: old.indexOf("发布时间"), size: 240});
    await table.client.updateWorksheet(table.worksheetId, {validations: [{id: "custom-tags", top: 1, bottom: 1000, left: old.indexOf("原因类型"), right: old.indexOf("原因类型"), type: "list", options: ["剪辑混乱"], strict: false, multiple: true}], conditionalFormats: [{id: "custom-color", top: 1, bottom: 1000, left: old.indexOf("处理备注"), right: old.indexOf("处理备注"), op: "not_empty", bg: "#c4e8d1"}]});
    const before = repairRows(await table.read())[0]!;
    await orderRepairColumns(table);
    await orderRepairColumns(table);
    const snapshot = await table.read();
    assert.deepEqual(snapshot.headers, [...repairHeaders, "自定义备注"]);
    assert.deepEqual(repairRows(snapshot)[0]!.fields, before.fields);
    assert.equal(snapshot.rows[0]!.id, before.id);
    const sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
    const date = repairHeaders.indexOf("发布时间");
    assert.equal((sheet.columns[date] as {size?: number}).size, 240);
    assert.equal(sheet.cells.find(cell => cell.rowId === before.id && cell.columnId === sheet.columns[date]!.id)?.style.numFmt, "yyyy-mm-dd hh:mm:ss");
    assert.equal(sheet.validations?.[0]?.left, repairHeaders.indexOf("原因类型"));
    assert.equal(sheet.validations?.[0]?.multiple, true);
    assert.equal(sheet.conditionalFormats?.[0]?.left, repairHeaders.indexOf("处理备注"));
  } finally { await server.stop(); await rm(directory, { recursive: true, force: true }); }
});
