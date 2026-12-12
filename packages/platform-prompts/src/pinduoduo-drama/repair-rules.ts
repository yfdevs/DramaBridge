import { commonContentSafetyInstructions } from "./content-safety.js";

export const deliveryRule =
  "平均视频码率 ≥6 Mbps，分辨率 ≥1080P，单集时长 ≥30 秒。低于 30 秒可尝试变速，导出后重新检查。";
// Rechecked 2026-12-08: Feishu OhVAwmwMEiQXkakuuYfc46hYnpd, sheet 78d2f6, A1:C8.
// C3/C5 explicitly include impolite dialogue; apply it to every task below.
const contentFocus =
  "逐段定位以下内容：脏话（如“他妈的”“傻逼”“死”）及不良言论（如“断子绝孙”“不下蛋的母鸡”），对照字幕与对白；穿着暴露；政府机构名称、警徽、国旗、国徽、枪支或棍棒；钱财画面及“多少万”等金额字幕和对白；全片出现马赛克的位置。";
const speechEdit = "删掉脏话或不良言论的字幕及对应音频。";
const symbolEdit = "删掉出现政府机构名称、警徽、国旗、国徽、枪支或棍棒的画面。";
const exposureEdit = "删掉穿着暴露的镜头，或放大画面以裁掉暴露部位。";
const mosaicEdit = "删除有马赛克的画面，或放大裁掉马赛克区域。";
const contentEdit = [
  speechEdit,
  exposureEdit,
  symbolEdit,
  "删掉钱财画面、金额字幕及对应音频，或放大画面裁掉钱财。",
  mosaicEdit,
].join("");
export const initialRepairRules = [
  ["不良导向", "不良导向", contentFocus, contentEdit],
  [
    "第三方信息",
    "第三方信息",
    "查找画面中出现的二维码或品牌名字。标出起止时间、所在位置，以及能辨认的品牌文字。",
    "删除出现的二维码或品牌名字。",
  ],
  [
    "违反法律法规",
    "违反法律法规|协议规则",
    contentFocus,
    [
      speechEdit,
      "删掉穿着暴露的画面。",
      symbolEdit,
      "删掉钱财画面、金额字幕及对应音频。全片排除马赛克。",
    ].join(""),
  ],
  [
    "低质制作",
    "低质制作",
    "逐段检查穿着暴露的画面，并逐段查找马赛克。分别标明涉及的时间范围和画面区域。",
    exposureEdit + mosaicEdit,
  ],
  [
    "画面拼接",
    "画面拼接不流畅|剪辑混乱",
    "回放开头和结尾，逐句对照字幕与同一时段的声音。重点找只有一句字幕却没有对应声音的位置。没有转写不能证明无声。",
    "确认后只删除没有对应声音的那一句字幕，保留同期画面和声音。",
  ],
  ["疑似违规", "疑似违规", contentFocus, contentEdit],
];

export function pinduoduoRuleBasis(matchesType: boolean, keyword?: string) {
  return matchesType ? "平台类型" : keyword ? `反馈含“${keyword}”` : "";
}

export function buildPinduoduoRepairInstructions(
  fields: Record<string, string>,
  rules: readonly { type: string; basis: string; focus: string; edit: string }[],
  hasPriority: boolean,
  delivery: string,
) {
  const reason = fields["拒绝原因"];
  return [
    `视频ID ${fields["视频ID"]}，剧名 ${fields["剧名"] || fields["视频标题"]}，集数 ${fields["第几集"] || "未知"}。`,
    `平台反馈（仅供定位，不作为证据）：${reason || "未提供"}`,
    commonContentSafetyInstructions,
    hasPriority ? "优先核对以下命中规则：" : "未匹配到具体规则，按以下规则通查：",
    ...rules.map(
      (rule) =>
        `【${rule.type}】${rule.basis ? `（${rule.basis}）` : ""}${rule.focus} 修改建议参考：${rule.edit}`,
    ),
    "通用成片要求：" + (delivery || deliveryRule),
    "同时留意其他可见或可听的问题，即使没有对应规则也要记录。",
  ].join("\n");
}
