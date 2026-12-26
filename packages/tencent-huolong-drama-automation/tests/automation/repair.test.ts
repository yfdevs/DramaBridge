import assert from "node:assert/strict";
import test from "node:test";
import { readRepairTasks } from "../../src/automation/repair.js";

const album = (cid: string, shelf = 1, verify = 102) => ({
  cid, title: "测试", video_num: 1, publish_date_desc: "2026-12-22",
  shelf_status: { status: shelf, desc: "新上架文案" },
  verify_status: { status: verify, desc: "新审核文案", desc_datil: "样片问题" },
});
const read = (rows: ReturnType<typeof album>[]) => async (page: number) => ({
  pagination: { page, page_size: 10, total: rows.length }, list: rows.slice((page - 1) * 10, page * 10),
});
const detail = async (cid: string) => ({ info: { cid, error_reason: cid === "0" ? {} : { future: "未知字段" } } });
const noop = () => {};

test("reads every CID, retaining changed labels, unknown fields and empty error maps", async () => {
  const rows = Array.from({ length: 11 }, (_, i) => album(String(i)));
  const tasks = await readRepairTasks(read(rows), detail, noop);
  assert.equal(tasks.length, 11);
  assert.equal(tasks[0]?.verify_status.desc_datil, "样片问题");
  assert.equal(tasks[10]?.shelf_status.desc, "新上架文案");
  assert.deepEqual(tasks[10]?.error_reason, { future: "未知字段" });
  assert.deepEqual(await readRepairTasks(read([]), detail, noop), []);
});

test("refuses mixed statuses, duplicate IDs, missing pages and mismatched details", async () => {
  for (const row of [album("a", 4), album("a", 1, 101), album("a", 999), album("a", 1, 999)]) {
    await assert.rejects(readRepairTasks(read([row]), detail, noop));
  }
  await assert.rejects(readRepairTasks(read([album("a"), album("a")]), detail, noop), /重复/);
  await assert.rejects(readRepairTasks(read([album("a")]), () => detail("b"), noop), /不匹配/);
  await assert.rejects(readRepairTasks(async () => ({ pagination: { page_size: 10, page: 1, total: 1 }, list: [] }), detail, noop), /变化/);
});
