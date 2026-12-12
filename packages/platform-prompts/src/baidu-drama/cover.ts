import { coverReviewSystemPrompt } from "../shared/cover-review.js";

type BaiduCoverKind = "landscape" | "portrait";

export const baiduAiCoverPromptVersion = "baidu-counterpart-cover-v5-clear-title-relaxed-review";

export function buildBaiduCounterpartCoverPrompt(
  options: {
    kind: BaiduCoverKind;
    sourceKind: BaiduCoverKind | "generic";
    title: string;
  },
  retry = false,
) {
  const targetLabel = options.kind === "landscape" ? "宽幅横向" : "纵向";
  const sourceDescription =
    options.sourceKind === "landscape"
      ? "横向"
      : options.sourceKind === "portrait"
        ? "纵向"
        : "通用";
  const prompt = [
    `生成一张带完整中文剧名的${targetLabel}短剧成品海报。`,
    `画面主标题文字：${JSON.stringify(options.title)}。引号不绘入图片。按此文字顺序写全剧名，只排一次，长标题可以换行。`,
    `参考这张${sourceDescription}封面中的主要人物、服饰、时代和绘画风格，保留作品辨识度。`,
    options.kind === "landscape"
      ? "横向构图：人物安排在中上部，背景自然向左右延伸，画面下方排完整大标题。"
      : "纵向构图：主要人物安排在中上部，下方安排完整大标题，人物和标题形成清晰层次。",
    "主标题用清楚易读、与画面协调的中文海报字，和背景有明显反差，四周留边，不遮挡人脸。直接把标题绘入成图，不要只留空白标题区。",
    "人物鲜明，背景简洁，光影自然，画面精细。不要简单拉伸、镜像或重复拼接参考图。",
    "只绘制指定剧名，不沿用参考图的其他文字，不添加宣传文案、水印、二维码、尺寸标注或操作界面。",
  ].join("\n");
  return retry
    ? prompt +
        `\n重新制作：将指定剧名 ${JSON.stringify(options.title)} 放大并完整排入下方，与背景拉开反差；保持人物和背景简洁，只保留指定剧名。`
    : prompt;
}

export function buildBaiduCoverReviewPrompts(title: string) {
  return {
    prompt: [
      "按宽松的商业海报标准检查这张封面，只拦截明确影响使用的问题。",
      `目标剧名：${JSON.stringify(title)}。允许艺术字、分行、竖排、局部重复、标点变化及轻微笔画瑕疵；整体能辨认出目标剧名即可。`,
      "titleEvidence：只有确实看见海报没有主标题、主标题完全无法辨认或明显是错误剧名时填 clear；仅因 OCR 漏识、艺术字、遮挡或无法确信时填 uncertain，不得据此断言缺少剧名。",
      "辅助文案、地点、年代、人物介绍、宣传语、装饰小字及疑似乱码只记 warnings，不阻断。",
      "只有明确的其他作品名、广告引流、联系方式、二维码、水印或技术操作界面才属于额外文字的阻断问题。blockingIssues 必须描述实际位置及内容；无法确认时只记 warnings。",
      "detectedTexts 只记录图片上实际读到的文字，不能照抄目标剧名充当识别结果。",
      "只返回 JSON 对象，不要 Markdown 或解释。格式：" +
        JSON.stringify({
          titlePresent: true,
          titleReadable: true,
          titleSeverelyIncorrect: false,
          titleEvidence: "uncertain",
          hasProhibitedOverlay: false,
          hasClearlyUnrelatedOrGibberishText: false,
          detectedTexts: [title],
          blockingIssues: [],
          warnings: [],
        }),
    ].join("\n"),
    systemPrompt: coverReviewSystemPrompt,
  };
}
