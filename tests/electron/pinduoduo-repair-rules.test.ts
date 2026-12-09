import assert from "node:assert/strict";
import test from "node:test";
import { buildRepairInstructions, initialRepairRules, ruleHeaders } from "../../electron/platforms/pinduoduo-drama/repair-rules";

const snapshot = {
  spreadsheet: "demo", sheet: { sheet_id: "1", title: "规则引擎" }, revision: 1,
  headers: ruleHeaders, rows: initialRepairRules.map((values, i) => ({ id: i, number: i + 2, values })),
};
test("规则同时按原因类型和关键词匹配，保留其他发现", () => {
  const prompt = buildRepairInstructions(snapshot, { 原因类型: "第三方信息", 拒绝原因: "剪辑混乱" });
  assert.match(prompt, /【第三方信息】/);
  assert.match(prompt, /【画面拼接】/);
  assert.doesNotMatch(prompt, /【低质制作】/);
  assert.match(prompt, /没有对应规则也要记录/);
  assert.match(prompt, /通用内容检查/);
  assert.match(prompt, /不礼貌/);
  assert.match(prompt, /字幕本身的不当内容可按原帧取证/);
  assert.match(prompt, /不据此自动删音轨/);
});
test("无匹配时使用当前工作表的全部规则，包括手工新增的规则", () => {
  const custom = { ...snapshot, rows: [...snapshot.rows, { id: 20, number: 22, values: ["低质制作", "黑屏", "检查全黑画面", "替换黑帧"] }] };
  const prompt = buildRepairInstructions(custom, { 拒绝原因: "未知原因" });
  assert.match(prompt, /通查/);
  assert.match(prompt, /替换黑帧/);
  assert.throws(() => buildRepairInstructions({ ...custom, headers: [...ruleHeaders, "重点分析"] }, {}), /唯一/);
});
