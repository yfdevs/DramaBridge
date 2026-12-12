export const douyinSummaryInstructions = {
  fieldName: "抖音短剧剧情简介",
  instructions:
    "最终101-200字符（含标点），忠于原文，过长自然压缩、过短自然扩写；只输出简介，不输出字数说明",
};

export function buildDouyinNetdiskSummaryInstructions(
  originalTitle: string,
  texts: readonly { content: string }[],
) {
  return {
    fieldName: "抖音短剧剧情简介",
    context: `剧名：${originalTitle}\n资料：${texts
      .map((text) => text.content)
      .join("\n")
      .slice(0, 6000)}`,
    instructions:
      "简介不足101字符时忠于资料自然扩写，超过200字符时压缩；最终为101-200字符（含标点），不得虚构剧情，不输出字数说明",
  };
}
