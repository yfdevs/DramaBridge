import { cinematicPosterArtDirection } from "../shared/poster-art-direction.js";

type KuaishouCoverKind = "drama" | "episode";
type KuaishouTextlessVariant = number;

export const kuaishouCoverPromptVersion = "kuaishou-cover-counterpart-v5-cinematic";
export const kuaishouTextlessPromptVersion = "kuaishou-textless-v3-cinematic";

export function buildKuaishouCounterpartCoverPrompt(options: {
  kind: KuaishouCoverKind;
  title: string;
}) {
  const sourceKind = options.kind === "drama" ? "竖版" : "横版";
  const outputKind = options.kind === "drama" ? "横版" : "竖版";
  const composition =
    options.kind === "drama"
      ? "将竖版画面自然扩展到左右两侧，补全与原图一致的场景，必要时重新排布人物与剧名"
      : "将横版画面重新排布为竖版，优先保留主要人物的面部、上半身、关键道具和完整剧名";
  return [
    cinematicPosterArtDirection(),
    `根据参考${sourceKind}封面，将它改造成一张可直接发布的短剧${outputKind}成品封面`,
    "保持原封面的核心人物、人物关系、面部特征、服饰、时代背景、色彩气质和作品辨识度",
    composition,
    "除完整准确的剧名外，禁止出现任何其他文字；严格禁止出现地点、年代、人物身份、角色、演员信息、宣传语、装饰性小字或剧情文案",
    "严格禁止在画面中出现画幅比例、尺寸、分辨率、像素值、相机参数、操作按钮、信息栏或任何技术参数",
    "不得简单拉伸、镜像、重复拼接、添加边框，不得裁断人脸、头部、主要人物或关键道具",
    "所有主要人物和剧名放在画面中央区域，四周留出充足的纯场景背景，确保发布裁剪后仍能完整展示",
    `剧名必须完整准确地展示为“${options.title}”，不改字、不漏字；允许分行、竖排、标点调整，以及符合海报设计的局部标题重复`,
    "除完整准确的剧名外，禁止出现任何辅助文案、地点、年代、人物身份、角色或演员信息、剧情氛围词、宣传语和装饰性小字",
    "不得出现其他作品名称、随机乱码、联系方式、账号、广告引流、二维码、平台或品牌水印，以及画幅比例、分辨率、尺寸、相机参数、操作按钮、信息栏等技术或伪界面文字",
    "参考图中的合理海报文案可以保留或重新设计；无法确认含义的装饰纹理不要强行生成为文字",
    "直接输出干净的成品海报，不要输出设计稿、模板、制作说明或界面预览",
  ].join("\n");
}

export function buildKuaishouTextlessVariantCoverPrompt(options: {
  kind: KuaishouCoverKind;
  variant: KuaishouTextlessVariant;
  summary: string;
}) {
  const directions = [
    "突出核心人物之间的情绪张力，采用具有电影感的近景和自然背景",
    "突出故事发生的场景、关键道具和人物关系，采用有纵深感的中景构图",
    "突出主角的行动力和关键转折，采用富有动势的构图与清晰的前后景层次",
    "突出人物命运对比与剧情高潮，采用完整群像或具有悬念感的环境构图",
    "突出核心冲突后的命运抉择与情感余韵，采用富有故事感的远近景结合构图",
    "突出隐藏关系揭晓后的情感冲击，采用人物对峙与环境细节相呼应的构图",
    "突出最终高潮与人物命运走向，采用具有收束感和视觉张力的全新构图",
  ];
  const direction = directions[(options.variant - 2) % directions.length]!;
  return [
    cinematicPosterArtDirection(),
    `创作一张无字影视剧照，${options.kind === "drama" ? "横向" : "竖向"}构图，画面只有人物与场景`,
    "参考图仅用于人物外貌、服饰和时代风格；不参考原图的文字、标题或海报排版",
    `故事背景（仅用于理解情节，不要把这些内容写在图上）：${options.summary.slice(0, 600)}`,
    direction,
    "保留原剧主要人物的外貌、服饰、时代和作品辨识度；重新设计画面，不要简单裁切、拼接、镜像或复制原封面",
    "这是一张纯画面封面。彻底去掉参考图中所有剧名、标题、文字、字母、数字、标志、水印、二维码、字幕、按钮和排版元素；不要绘制任何新文字",
    "招牌、屏幕、书本、衣服和道具表面使用自然的纯色或无字纹理，不出现可辨认的字符",
    "人物面部与关键道具完整自然，主体处于安全区域，四周留出裁切余量。直接输出可发布的成品图",
  ].join("\n");
}
