import type { FolioTable } from "@dramabridge/folio";
import { pinduoduoRepairProblemTypes } from "../../../packages/pinduoduo-drama-automation/src/repair/records";
import { deliveryHeader, deliveryRule, initialRepairRules, ruleHeaders } from "./repair-rules";

const contentFocus = "核对侮辱性台词及字幕、暴露画面、机关名称或徽标、武器、钱财与金额、马赛克。记录出现位置与剧情语境。";
const contentEdit = "指出需同步删改的对白与字幕；标出建议删镜或重新裁切的画面范围。";
const previousDefaults = [
  ["不良导向", "不良导向", contentFocus, contentEdit],
  ["第三方信息", "第三方信息|二维码|品牌", "检查角标、背景、道具和字幕中的二维码、品牌名或站外联系方式。", "指出标识所在位置，建议替换素材、删除标识或裁切镜头。"],
  ["违反法律法规", "违反法律法规|协议规则", contentFocus, contentEdit],
  ["低质制作", "低质制作|低质", "检查暴露和马赛克区域，也检查画面、音频或字幕是否缺失、模糊或难以辨认。", "标出需要替换或裁切的镜头；注明需要重新配音或排字幕的片段。"],
  ["画面拼接", "画面拼接|剪辑混乱", "重点核对开头、结尾和转场前后的字幕、动作、对白是否连续。", "指出断点两侧的内容，建议调整剪切点并同步字幕和音轨。"],
  ["疑似违规", "疑似违规", contentFocus, contentEdit],
];


export async function configureRepairRuleTable(table: FolioTable, seedEmpty: boolean, migrateDefaults: boolean) {
  const snapshot = await table.read();
  const columns = ruleHeaders.map(header => {
    if (snapshot.headers.filter(h => h === header).length !== 1) throw new Error(`规则引擎需要唯一的“${header}”列`);
    return snapshot.headers.indexOf(header);
  });
  const asRecord = (values: string[]) => Object.fromEntries(ruleHeaders.map((header, i) => [header, values[i]!]));
  if (seedEmpty && !snapshot.rows.some(row => row.values.some(Boolean))) {
    const result = await table.client.appendRecords(table.worksheetId, initialRepairRules.map(asRecord), { expectedWorksheetRevision: snapshot.revision });
    if (result.conflicts.length) throw new Error("规则表正在被编辑，请重试");
  } else if (migrateDefaults) {
    const updates = snapshot.rows.flatMap(row => {
      const old = previousDefaults.find(values => values[0] === row.values[columns[0]!]);
      const next = initialRepairRules.find(values => values[0] === old?.[0]);
      if (!old || !next) return [];
      // Upgrade untouched default cells, preserving the operator's edits and extra columns.
      const prior = ["画面拼接", "画面拼接不流畅|剪辑混乱", "分别检查视频开头和结尾，对照各自的字幕与同一时段的音频，标出不一致的时间和内容。", "将视频开头和结尾的字幕分别与对应音频统一。"];
      const values = Object.fromEntries(ruleHeaders.flatMap((header, i) =>
        (row.values[columns[i]!] === old[i] || (old[0] === prior[0] && row.values[columns[i]!] === prior[i])) && row.values[columns[i]!] !== next[i] ? [[header, next[i]!]] : []));
      return Object.keys(values).length ? [{ rowNumber: row.number, values }] : [];
    });
    if (updates.length) {
      const result = await table.client.updateRecords(table.worksheetId, updates, { expectedWorksheetRevision: snapshot.revision });
      if (result.conflicts.length) throw new Error("规则表正在被编辑，请重试");
    }
  }
  let fresh = await table.read();
  if (!fresh.headers.includes(deliveryHeader)) {
    let n = fresh.headers.length + 1;
    let letter = "";
    while (n > 0) {
      n--;
      letter = String.fromCharCode(65 + n % 26) + letter;
      n = Math.floor(n / 26);
    }
    const result = await table.client.writeValues(table.worksheetId, letter + "1", [[deliveryHeader], [deliveryRule]], { expectedWorksheetRevision: fresh.revision });
    if (result.conflicts.length) throw new Error("规则表正在被编辑，请重试");
    fresh = await table.read();
  }
  const sheet = (await table.client.getWorksheet(table.worksheetId)).worksheet;
  if (fresh.revision !== sheet.revision) throw new Error("规则表正在被编辑，请重试");
  const column = fresh.headers.indexOf("问题类型");
  if (column < 0) throw new Error("规则引擎缺少问题类型列");
  const id = "pinduoduo-repair-rule-type";
  await table.client.updateWorksheet(table.worksheetId, { expectedRevision: sheet.revision,
    validations: [...(sheet.validations ?? []).filter(item => item.id !== id), {
      id, top: 1, bottom: 100000, left: column, right: column,
      type: "list", options: [...pinduoduoRepairProblemTypes], strict: true, multiple: false,
    }],
  });
}
