import type { FolioTable, TableSnapshot } from "@dramabridge/folio";
import { pinduoduoRepairKey, pinduoduoRepairStatuses, pinduoduoRepairProblemTypes, rejectionTags, type PinduoduoRepairVideo } from "../../../packages/pinduoduo-drama-automation/src/repair/records";

export const repairHeaders = ["处理状态", "剧名", "第几集", "原因类型", "拒绝原因", "分析与修改方案", "修复文件", "补传视频ID", "处理备注", "视频ID", "归属主体", "视频标题", "总集数", "发布时间", "采集时间", "视频状态", "审核是否通过", "视频链接"];
export const repairEditableHeaders = ["处理状态", "分析与修改方案", "修复文件", "补传视频ID", "处理备注"] as const;

const obsoleteHeaders = ["记录主键", "创作者UID", "创作者", "来源账号", "集数", "平台状态", "原因分类", "平台状态码", "封面链接", "后台地址", "首次采集时间", "最后采集时间", "原因指纹", "原因变更时间", "负责人", "优先级", "AI定位结果", "本地视频文件"];
function address(column: number, row: number) {
  let letters = "";
  for (let n = column + 1; n; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + (n - 1) % 26) + letters;
  return `${letters}${row}`;
}
/** Migrate the initial wide template, preserving both AI findings and human plans. */
export async function compactRepairTable(table: FolioTable) {
  let snapshot = await table.read();
  if (!snapshot.headers.includes("记录主键") && !snapshot.headers.includes("创作者UID") && !snapshot.headers.includes("来源账号")) return;
  const ids = snapshot.rows.map(row => row.values[snapshot.headers.indexOf("视频ID")]).filter(Boolean);
  if (ids.some(id => !/^\d+$/.test(id!)) || new Set(ids).size !== ids.length) throw new Error("旧改剧表有重复或无效的视频 ID，请合并后再精简列");
  const plan = snapshot.headers.indexOf("修改方案"), analysis = snapshot.headers.indexOf("AI定位结果");
  if (plan < 0 && !snapshot.headers.includes("分析与修改方案")) throw new Error("旧改剧表的方案列已变更，请先整理表头");
  if (plan >= 0) {
    if (snapshot.headers.includes("分析与修改方案")) throw new Error("旧改剧表有重复方案列，请先整理表头");
    const cells = [{ address: address(plan, 1), raw: "分析与修改方案" }];
    for (const row of snapshot.rows) {
      if (analysis < 0 || !row.values[analysis]) continue;
      cells.push({ address: address(plan, row.number), raw: [row.values[analysis], row.values[plan] ? `修改方案：${row.values[plan]}` : ""].filter(Boolean).join("\n\n") });
    }
    const written = await table.client.writeCells(table.worksheetId, cells, { expectedWorksheetRevision: snapshot.revision });
    if (written.conflicts.length) throw new Error("精简列时发生协作冲突，请刷新后重试");
  }
  snapshot = await table.read();
  let sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
  if (sheet.revision !== snapshot.revision) throw new Error("表格正在被修改，请稍后重试精简列");
  for (let index = snapshot.headers.length - 1; index >= 0; index--) {
    if (!obsoleteHeaders.includes(snapshot.headers[index]!)) continue;
    sheet = (await table.client.updateStructure(table.worksheetId, { op: "delete_col", index, count: 1, expectedRevision: sheet.revision })).worksheet;
  }
  await ensureRepairSubjectColumn(table);
}

async function ensureRepairSubjectColumn(table: FolioTable) {
  const snapshot = await table.read();
  if (!snapshot.headers.includes("归属主体")) {
    const sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
    if (sheet.revision !== snapshot.revision) throw new Error("表格正在被修改，请稍后重试");
    const column = snapshot.headers.indexOf("视频ID") + 1;
    if (column === 0) throw new Error("改剧表缺少视频 ID 列");
    if (snapshot.headers[column] !== "") await table.client.updateStructure(table.worksheetId, { op: "insert_col", index: column, count: 1, expectedRevision: sheet.revision });
    const fresh = await table.read();
    const result = await table.client.writeValues(table.worksheetId, address(fresh.headers.indexOf("视频ID") + 1, 1), [["归属主体"]], { expectedWorksheetRevision: fresh.revision });
    if (result.conflicts.length) throw new Error("添加归属主体列时发生协作冲突，请重试");
  }
}

export function repairDateSerial(value: number | string) {
  const timestamp = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error("平台时间无效，未写入记录");
  // Excel serials store wall-clock time. Platform operations use Beijing time.
  return String((timestamp + 8 * 3600000) / 86400000 + 25569);
}

async function formatRepairCells(table: FolioTable, keys?: Set<string>) {
  const snapshot = await table.read();
  const rows = repairRows(snapshot);
  let sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
  if (snapshot.revision !== sheet.revision) throw new Error("Folio 正在编辑，请重试设置单元格格式");
  const byCell = new Map(sheet.cells.map(cell => [`${cell.rowId}:${cell.columnId}`, cell]));
  const writes: Array<{ address: string; stylePatch: { numFmt: string } }> = [];
  for (const row of rows) {
    if (keys && !keys.has(row.fields["视频ID"]!)) continue;
    for (const header of ["视频ID", "补传视频ID", "发布时间", "采集时间"]) {
      const column = snapshot.headers.indexOf(header);
      const old = byCell.get(`${row.id}:${sheet.columns[column]!.id}`);
      if (old?.style.numFmt) continue;
      writes.push({ address: address(column, row.number), stylePatch: { numFmt: header.endsWith("ID") ? "@" : "yyyy-mm-dd hh:mm:ss" } });
    }
  }
  if (writes.length) {
    const result = await table.client.writeCells(table.worksheetId, writes, { expectedWorksheetRevision: sheet.revision });
    if (result.conflicts.length) throw new Error("日期格式设置发生协作冲突，请重试采集");
    sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
  }
  const column = snapshot.headers.indexOf("原因类型");
  const tags = [...pinduoduoRepairProblemTypes];
  const colors = ["#ffe0d2", "#e4defc", "#f9d8e1", "#fff0c2", "#c7e9e7", "#e0e1e6"];
  const optionColors = Object.fromEntries(tags.map((tag, index) => [tag, colors[index]!]));
  await table.client.updateWorksheet(table.worksheetId, { expectedRevision: sheet.revision,
    validations: [...(sheet.validations ?? []).filter(rule => rule.id !== "pinduoduo-repair-reason-tags"), {
      id: "pinduoduo-repair-reason-tags", top: 1, bottom: 100000, left: column, right: column,
      type: "list", options: tags, optionColors, showColors: true, multiple: true, strict: true, hint: "仅选参照表六类；无法对应时留空，查看拒绝原因后人工确认",
    }],
  });
}

export function repairRows(snapshot: TableSnapshot) {
  for (const header of repairHeaders) {
    if (snapshot.headers.filter(value => value === header).length !== 1) throw new Error(`改剧表需要唯一的“${header}”列，请修正 Folio 表头后重试`);
  }
  const rows = snapshot.rows.map(row => ({ ...row, fields: Object.fromEntries(snapshot.headers.map((header, i) => [header, row.values[i] ?? ""])) }));
  const keys = new Set<string>();
  for (const row of rows) {
    const key = row.fields["视频ID"]!;
    if (!key && row.values.some(Boolean)) throw new Error(`Folio 第 ${row.number} 行缺少视频 ID，请移走手工插入的无主键记录`);
    if (!key) continue;
    if (keys.has(key)) throw new Error(`改剧表存在重复主键：${key}，请合并重复行后重试`);
    pinduoduoRepairKey(key);
    keys.add(key);
  }
  return rows.filter(row => row.fields["视频ID"]);
}

export async function upsertRepairVideos(table: FolioTable, videos: PinduoduoRepairVideo[]) {
  const snapshot = await table.read();
  const rows = repairRows(snapshot);
  const existing = new Map(rows.map(row => [row.fields["视频ID"], row]));
  const updates: Array<{ rowNumber: number; values: Record<string, string> }> = [];
  const additions: Record<string, string>[] = [];
  const batch = new Set<string>();
  for (const video of videos) {
    const key = pinduoduoRepairKey(video.feedId);
    if (batch.has(key)) throw new Error("平台在同一页返回了重复视频 ID，未提交本页");
    batch.add(key);
    const old = existing.get(key);
    const reason = video.memo?.trim() || old?.fields["拒绝原因"] || "";
    const title = video.desc || video.title || "";
    const values: Record<string, string> = {
      视频ID: key, 归属主体: video.subjectName, 视频标题: title, 拒绝原因: reason, 视频链接: video.mediaUrl ?? old?.fields["视频链接"] ?? "",
      审核是否通过: video.dramaAuditStatus ?? old?.fields["审核是否通过"] ?? "未核实",
      视频状态: video.videoStatus ?? old?.fields["视频状态"] ?? "未核实",
      剧名: video.dramaTitle ?? old?.fields["剧名"] ?? "", 第几集: video.episodeNumber ? String(video.episodeNumber) : old?.fields["第几集"] ?? "",
      总集数: video.episodeCount ? String(video.episodeCount) : old?.fields["总集数"] ?? "",
      原因类型: rejectionTags(reason).join("\n"), 发布时间: repairDateSerial(video.publishTime), 采集时间: repairDateSerial(video.collectedAt),
    };
    if (old) updates.push({ rowNumber: old.number, values });
    else additions.push({ ...values, 处理状态: "待分析" });
  }
  let revision = snapshot.revision;
  if (updates.length) {
    const result = await table.client.updateRecords(table.worksheetId, updates, { expectedWorksheetRevision: revision });
    if (result.conflicts.length) throw new Error("Folio 正在被协作编辑，本页未完成，请重新采集（不会覆盖处理列）");
    // append uses a fresh revision after our update, while still rejecting external edits.
    const next = await table.read();
    repairRows(next);
    revision = next.revision;
  }
  if (additions.length) {
    // Re-read before append so a concurrent insertion cannot introduce duplicate keys.
    const fresh = await table.read();
    const freshKeys = new Set(repairRows(fresh).map(row => row.fields["视频ID"]));
    const missing = additions.filter(row => !freshKeys.has(row["视频ID"]));
    revision = fresh.revision;
    if (missing.length) {
      const worksheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
      if (worksheet.revision !== revision) throw new Error("新增记录前表格已变更，请重试");
      const requiredRows = Math.max(1, ...fresh.rows.map(row => row.number)) + missing.length;
      if (requiredRows > worksheet.rows.length) {
        const expanded = await table.client.updateStructure(table.worksheetId, {
          op: "insert_row", index: worksheet.rows.length, count: requiredRows - worksheet.rows.length,
          expectedRevision: revision,
        });
        revision = expanded.worksheet.revision;
      }
      const result = await table.client.appendRecords(table.worksheetId, missing, { expectedWorksheetRevision: revision });
      if (result.conflicts.length) throw new Error("新增记录时发生 Folio 协作冲突，请重新采集");
    }
    await formatRepairCells(table, batch);
    return { added: missing.length, updated: updates.length };
  }
  await formatRepairCells(table, batch);
  return { added: 0, updated: updates.length };
}

export async function editRepairRecord(table: FolioTable, key: string, values: Record<string, string>) {
  if (!Object.keys(values).length || Object.keys(values).some(header => !repairEditableHeaders.includes(header as typeof repairEditableHeaders[number]))) throw new Error("只能编辑处理列，平台字段由采集维护");
  if (values["处理状态"] && !pinduoduoRepairStatuses.includes(values["处理状态"] as typeof pinduoduoRepairStatuses[number])) throw new Error("无效的处理状态");
  if (Object.values(values).some(value => typeof value !== "string" || value.length > 30000)) throw new Error("处理内容过长或格式不正确");
  const snapshot = await table.read();
  const row = repairRows(snapshot).find(row => row.fields["视频ID"] === key);
  if (!row) throw new Error("记录已被移除，请刷新表格");
  const result = await table.client.updateRecords(table.worksheetId, [{ rowNumber: row.number, values }], { expectedWorksheetRevision: snapshot.revision });
  if (result.conflicts.length) throw new Error("记录已被其他人修改，请刷新后重试");
}

/** Reorder existing records as well as headers; preserve raw IDs, styles and custom columns. */
export async function orderRepairColumns(table: FolioTable) {
  const snapshot = await table.read();
  repairRows(snapshot);
  const order = [...repairHeaders.map(header => snapshot.headers.indexOf(header)),
    ...snapshot.headers.map((_, i) => i).filter(i => !repairHeaders.includes(snapshot.headers[i]!))];
  if (order.every((source, target) => source === target)) return;
  const sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
  if (sheet.revision !== snapshot.revision) throw new Error("列正在被编辑，请稍后重新整理");
  // Coordinate formulas require a native move operation; never silently change their meaning.
  if (sheet.cells.some(cell => cell.raw.startsWith("="))) throw new Error("改剧表包含公式，请先将公式转为值后整理列");
  const index = new Map(sheet.cells.map(cell => [`${cell.rowId}:${cell.columnId}`, cell]));
  const writes = [];
  for (let row = 0; row < sheet.rows.length; row++) {
    for (let target = 0; target < order.length; target++) {
      const source = order[target]!;
      if (source === target) continue;
      const before = index.get(`${sheet.rows[row]!.id}:${sheet.columns[target]!.id}`);
      const after = index.get(`${sheet.rows[row]!.id}:${sheet.columns[source]!.id}`);
      if (!before && !after) continue;
      writes.push({ address: address(target, row + 1), raw: after?.raw ?? "",
        stylePatch: { ...Object.fromEntries(Object.keys(before?.style ?? {}).map(key => [key, null])), ...after?.style } });
    }
  }
  if (writes.length > 100000) throw new Error("当前表格过大，请分表后整理列");
  const remap = <T extends { id: string; left: number; right: number }>(rules: T[] = []): T[] => rules.flatMap(rule => {
    const columns = sheet.columns.map((_, target) => target).filter(target => {
      const source = order[target] ?? target;
      return source >= rule.left && source <= rule.right;
    });
    const ranges: Array<{left: number; right: number}> = [];
    for (const column of columns) {
      const last = ranges[ranges.length - 1];
      if (last && last.right + 1 === column) last.right = column;
      else ranges.push({ left: column, right: column });
    }
    return ranges.map((range, i) => ({ ...rule, ...range, id: i ? `${rule.id}-part-${i}` : rule.id }));
  });
  await table.client.createVersion("改剧列排序前");
  const result = await table.client.writeCells(table.worksheetId, writes, { expectedWorksheetRevision: sheet.revision });
  if (result.conflicts.length) throw new Error("整理列时发生协作冲突，请重试");
  let revision = sheet.revision + 1;
  const configured = await table.client.updateWorksheet(table.worksheetId, { expectedRevision: revision,
    validations: remap(sheet.validations), conditionalFormats: remap(sheet.conditionalFormats) });
  revision = configured.worksheet.revision;
  for (let target = 0; target < order.length; target++) {
    const source = order[target]!;
    const width = (sheet.columns[source] as {size?: number}).size;
    if (width === undefined || width === (sheet.columns[target] as {size?: number}).size) continue;
    revision = (await table.client.updateStructure(table.worksheetId, { op: "resize_col", index: target, size: width, expectedRevision: revision })).worksheet.revision;
  }
}

export async function configureRepairTable(table: FolioTable) {
  await compactRepairTable(table);
  await ensureRepairSubjectColumn(table);
  const current = await table.read();
  const missing = repairHeaders.filter(header => !current.headers.includes(header));
  if (missing.length) {
    const sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
    if (sheet.revision !== current.revision) throw new Error("表头正在被修改，请刷新后重试");
    await table.client.updateStructure(table.worksheetId, { op: "insert_col", index: current.headers.length, count: missing.length, expectedRevision: sheet.revision });
    const fresh = await table.read();
    const written = await table.client.writeValues(table.worksheetId, address(current.headers.length, 1), [missing], { expectedWorksheetRevision: fresh.revision });
    if (written.conflicts.length) throw new Error("新增列时发生协作冲突，请重试");
  }
  await orderRepairColumns(table);
  let snapshot = await table.read();
  const unknownAudit = repairRows(snapshot).filter(row => !row.fields["审核是否通过"]).map(row => ({ rowNumber: row.number, values: { 审核是否通过: "未核实" } }));
  if (unknownAudit.length) {
    const written = await table.client.updateRecords(table.worksheetId, unknownAudit, { expectedWorksheetRevision: snapshot.revision });
    if (written.conflicts.length) throw new Error("初始化审核列时发生协作冲突，请重试");
    snapshot = await table.read();
  }
  const sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
  const column = snapshot.headers.indexOf("处理状态");
  await table.client.updateWorksheet(table.worksheetId, {
    expectedRevision: sheet.revision, frozenRows: 1,
    validations: [...(sheet.validations ?? []).filter(rule => !["pinduoduo-repair-status", "pinduoduo-repair-audit"].includes(rule.id)), {
      id: "pinduoduo-repair-status", top: 1, left: column, bottom: Math.max(100000, sheet.rows.length - 1), right: column,
      type: "list", options: [...pinduoduoRepairStatuses], strict: true,
    }, {
      id: "pinduoduo-repair-audit", top: 1, left: snapshot.headers.indexOf("审核是否通过"), bottom: 100000, right: snapshot.headers.indexOf("审核是否通过"),
      type: "list", options: ["审核通过", "审核未通过", "未核实"], strict: true, showColors: true,
      optionColors: { "审核通过": "#c7e9d3", "审核未通过": "#f9d8e1", "未核实": "#e0e1e6" },
    }],
  });
  await alignRepairReasonTypes(table);
  await formatRepairCells(table);
}

/** Collapse historical sub-tags without changing rejection text or human work. */
export async function alignRepairReasonTypes(table: FolioTable) {
  const snapshot = await table.read();
  const updates = repairRows(snapshot).flatMap(row => {
    const current = row.fields["原因类型"] ?? "";
    const next = [...new Set((current ? current.split("\n").filter(Boolean) : [row.fields["拒绝原因"] ?? ""]).flatMap(rejectionTags))].join("\n");
    // Preserve a legacy unclassified tag if this row has no original reason.
    return next === current ? [] : [{ rowNumber: row.number, values: {
      原因类型: next, ...(!row.fields["拒绝原因"] && current ? { 拒绝原因: current } : {}),
    } }];
  });
  if (!updates.length) return;
  const result = await table.client.updateRecords(table.worksheetId, updates, { expectedWorksheetRevision: snapshot.revision });
  if (result.conflicts.length) throw new Error("问题类型对齐时发生协作冲突，请刷新后重试");
}
