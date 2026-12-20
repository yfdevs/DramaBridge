import { cinematicPosterArtDirection } from "../shared/poster-art-direction.js";
import { coverReviewSystemPrompt } from "../shared/cover-review.js";

export const iqiyiLandscapePromptVersion = "iqiyi-landscape-v7-title";

type IqiyiCoverInput = {
  title: string;
  summary: string;
  dramaType: "comic-drama" | "short-drama";
  secondaryCategories: readonly string[];
};

function iqiyiTitleArtDirection(playlet: IqiyiCoverInput) {
  const genreText = [playlet.title, playlet.summary, ...playlet.secondaryCategories]
    .filter(Boolean)
    .join(" ");

  if (/海|鲛|美人鱼|渔|赶海|龙宫|水下|海洋/u.test(genreText)) {
    return "海洋奇幻商业海报艺术字：青蓝到银白的通透渐变，深海蓝立体描边，柔和水光外发光和少量浪花纹理；笔画有流动感但清晰易读，与海面、潮汐或水下光影自然融合";
  }
  if (/古装|宫廷|皇|帝|王妃|侯府|仙侠|武侠|江湖|修仙/u.test(genreText)) {
    return "古装传奇商业海报艺术字：有力量的中文书法展示体，金色或朱砂渐变，墨迹飞白、烫金边缘、厚重暗色描边和克制的光晕，具有影视主视觉气势";
  }
  if (/悬疑|复仇|谜|罪|凶|诡|惊悚|探案|秘密/u.test(genreText)) {
    return "悬疑影视海报艺术字：锐利凝练的中文标题字形，冷白或暗金主体，深色粗描边、局部裂纹和红色微光，营造紧张感但必须保持每个汉字清晰";
  }
  if (/甜宠|爱情|恋爱|婚|总裁|萌宝|心动|青春/u.test(genreText)) {
    return "情感甜宠商业海报艺术字：优雅流畅的中文展示字形，粉金或暖白渐变，细腻高光、柔和投影和轻盈装饰笔触，浪漫精致但不使用普通默认字体";
  }
  if (/都市|逆袭|重生|豪门|职场|商战|财富/u.test(genreText)) {
    return "都市逆袭商业海报艺术字：现代有冲击力的中文展示体，金属金或亮白渐变，深色立体挤压、清晰投影和电影级高光，突出力量感与高级感";
  }
  if (
    playlet.dramaType === "comic-drama" ||
    /漫剧|动漫|AI 2D|AI 3D|动态漫|沙雕漫/u.test(genreText)
  ) {
    return "高品质漫剧主视觉艺术字：有动势的粗体中文标题设计，鲜明渐变、双层描边、立体投影和适量能量光效，像专业漫画宣传海报标题而不是系统默认文字";
  }
  return "电影级中文商业海报艺术字：根据画面主色设计高对比渐变，使用双层描边、立体厚度、投影和克制的环境光效；字形有专门设计感，绝不使用普通默认字体或无效果纯色文字";
}

export function buildIqiyiLandscapeCoverPrompt(playlet: IqiyiCoverInput) {
  const contentType = playlet.dramaType === "comic-drama" ? "漫剧" : "短剧";
  return [
    cinematicPosterArtDirection(),
    `根据参考竖版封面，为爱奇艺${contentType}生成一张宽幅横向商业宣传海报`,
    "保持原封面的核心人物、人物关系、服饰、时代背景、色彩气质和作品辨识度",
    "将竖版画面自然扩展到左右两侧，补全真实一致的场景，不要简单拉伸、镜像、拼接或加边框",
    "主体位于安全区域，人物面部和关键道具完整清晰，适合宽屏展示",
    "【剧名文字是必须完成的主视觉元素】必须由图片生成模型直接在海报画面中绘制完整中文剧名，不留空白标题区，不交给后期添加",
    "先为完整片名留出高对比度的背景。所有字距上下边缘至少留出画面高度的六分之一，左右也要留白，避免宽屏适配时裁掉笔画",
    `主标题文字是：“${playlet.title}”。必须严格逐字使用该中文原文，不改字、不漏字、不使用拼音或英文替代；标点可按艺术排版省略或调整`,
    "把剧名设计成专业影视海报的核心艺术字或标题标志，占据明确的视觉层级；禁止使用普通默认字体、办公字体、无描边纯色字或像界面文本一样平铺",
    `本剧字效设计方向：${iqiyiTitleArtDirection(playlet)}`,
    "艺术字必须包含与题材协调的字形设计、渐变或材质、清晰描边、立体层次、投影或环境光效，并与场景光线和画面元素自然融合",
    "长剧名可以合理分成 2 至 3 行并调整字号，但文字顺序必须保持不变，所有汉字必须完整、醒目、清晰可辨；不能遮挡人物面部和关键道具",
    "参考图已有片名时，应以这里提供的准确剧名原文重新设计字效和排版；允许为艺术效果重复局部标题字样，但主标题必须完整清晰",
    "【文字要求】除完整准确的剧名外，禁止出现任何辅助文案，包括地点、年代、人物身份、剧情氛围词、宣传语或装饰性小字",
    "严禁出现其他作品名称、任何额外文字、随机乱码、联系方式、账号、广告引流、二维码、平台或品牌标志、水印，以及画幅比例、尺寸、分辨率、像素值、相机参数、操作按钮、信息栏等技术或伪界面文字",
    "移除参考图上的其他文案，装饰纹理不要生成为文字",
    `剧名原文：${playlet.title}`,
    `剧情与题材参考：${playlet.summary}`,
  ].join("\n");
}

export function buildIqiyiCoverRetryPrompt(prompt: string, failures: readonly string[] = []) {
  return [
    prompt,
    "\n上一张图片未通过验收，请重新生成。",
    failures.length ? `上次验收问题为${failures.join("、")}。` : "",
    "优先保证每个字都能看清。加大主标题，长标题按原顺序分行排版，降低字形特效，避免人物、光效、纹理遮住笔画。",
    "仅保留要求的剧名，逐字核对，去除其他作品名、乱码、广告、二维码、水印和技术界面文字。",
  ].filter(Boolean).join("\n");
}

export function buildIqiyiCoverReviewPrompts(title: string) {
  return {
    prompt: [
      "你是影视封面质量验收员。请检查主标题是否可辨认，以及是否存在明显不属于商业影视海报的内容。不要把规则执行得过严",
      `目标剧名是：“${title}”。允许分行、竖排、艺术字、局部重复和省略或替换标点；只要全部剧名文字完整可辨、字序正确，就应判定标题存在且可读`,
      "除完整准确的剧名外，禁止出现任何辅助文案、地点、年代、人物身份、剧情氛围词、宣传语、演员或角色信息和装饰性小字",
      "只有以下情况才是阻断问题：主标题缺失或存在明显错字漏字；出现另一部作品的名称；出现与画面毫无关系的随机乱码；出现联系方式、账号、广告引流、二维码、平台水印；出现分辨率、尺寸、相机参数、操作按钮或伪界面等技术文字",
      "不确定某段小字是否相关时放入 warnings，不要放入 blockingIssues，也不要因此设置阻断字段。装饰纹理不应误判为文字",
      "请列出实际识别到的文字。titleSeverelyIncorrect 只表示明确的错字、漏字或完全不同的标题，不包括标点差异、分行或重复",
      "只返回 JSON 对象，不要 Markdown 或解释。格式：" +
        JSON.stringify({
          titlePresent: true,
          titleReadable: true,
          titleSeverelyIncorrect: false,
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
