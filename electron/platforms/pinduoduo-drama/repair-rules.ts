import { buildPinduoduoRepairInstructions, pinduoduoRuleBasis } from "@dramabridge/platform-prompts";
import type { TableSnapshot } from "@dramabridge/folio";

import { pinduoduoRepairProblemTypes } from "../../../packages/pinduoduo-drama-automation/src/repair/records";

export { deliveryRule, initialRepairRules } from "@dramabridge/platform-prompts";

export const ruleHeaders = ["问题类型", "原因关键词", "重点分析", "修改方法"];
export const deliveryHeader = "通用成片要求";

export function buildRepairInstructions(snapshot: TableSnapshot, fields: Record<string, string>) {
  const columns = ruleHeaders.map(header => {
    if (snapshot.headers.filter(value => value === header).length !== 1) throw new Error(`规则引擎需要唯一的“${header}”列`);
    return snapshot.headers.indexOf(header);
  });
  const reason = fields["拒绝原因"] || "";
  const tags = (fields["原因类型"] || "").split("\n").map(tag => tag.trim());
  const rules = snapshot.rows.filter(row => columns.some(index => row.values[index]?.trim())).map(row => {
    const [type, keywords, focus, edit] = columns.map(index => row.values[index]?.trim() || "");
    if (!type || !focus || !edit) throw new Error(`规则引擎第 ${row.number} 行缺少问题类型、重点分析或修改方法`);
    if (!pinduoduoRepairProblemTypes.some(option => option === type)) throw new Error(`请在规则引擎第 ${row.number} 行从问题类型下拉框选择改剧表已有类型`);
    const keyword = [type, ...(keywords ?? "").split(/[|｜\n]/)].map(word => word.trim()).find(word => word && reason.includes(word));
    const basis = pinduoduoRuleBasis(tags.includes(type), keyword);
    return { type, matched: !!basis, basis, focus, edit };
  });
  if (!rules.length) throw new Error("请先在 Folio 规则引擎中填写分析规则");
  const priority = rules.filter(rule => rule.matched);
  const deliveryColumn = snapshot.headers.indexOf(deliveryHeader);
  const delivery = snapshot.rows.map(row => row.values[deliveryColumn]?.trim()).filter(Boolean).join("\n");
  const instructions = buildPinduoduoRepairInstructions(fields, priority.length ? priority : rules, priority.length > 0, delivery);
  if (instructions.length > 12000) throw new Error("本次命中的规则过长，请精简重点分析或修改方法");
  return instructions;
}
