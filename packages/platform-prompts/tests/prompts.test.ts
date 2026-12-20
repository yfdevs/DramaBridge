import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBaiduCounterpartCoverPrompt,
  buildBaiduEpisodeFilenamePrompts,
  buildDouyinNetdiskSummaryInstructions,
  buildHuolongCoverPrompt,
  buildIqiyiCoverRetryPrompt,
  buildKuaishouTextlessVariantCoverPrompt,
  buildPinduoduoReviewPrompts,
  buildQqCoverRetryPrompt,
  buildTaobaoEpisodeMetadataPrompts,
  buildTextLengthPrompts,
  commonContentSafetyInstructions,
  PINDUODUO_REVIEW_TEMPLATES,
  qqSummaryInstructions,
  withPinduoduoSafetyInstructions,
} from "../src/index.js";

test("百度网盘选集和百度短剧封面分别使用文件信息与剧名", () => {
  const title = "海上“第一”";
  const files = buildBaiduEpisodeFilenamePrompts({
    resourceName: title,
    expectedEpisodeCount: 2,
    candidates: [{ id: 3, name: "第一集.mp4", path: "/正片/第一集.mp4" }],
  });
  assert.match(files.prompt, /第1集至第2集/);
  assert.match(files.prompt, /正片\/第一集.mp4/);
  const options = { kind: "landscape", sourceKind: "portrait", title } as const;
  const cover = buildBaiduCounterpartCoverPrompt(options);
  const retry = buildBaiduCounterpartCoverPrompt(options, true);
  assert.ok(cover.includes(JSON.stringify(title)));
  assert.doesNotMatch(cover, /重新制作|第一集.mp4/);
  assert.ok(retry.startsWith(cover + "\n重新制作"));
});

test("QQ 和爱奇艺各自追加验图反馈，保留首轮提示词", () => {
  const base = "第一版";
  const feedback = "错".repeat(510);
  assert.equal(buildQqCoverRetryPrompt(base, ""), base);
  const retry = buildQqCoverRetryPrompt(base, feedback);
  assert.ok(retry.startsWith(base));
  assert.ok(retry.includes(feedback.slice(0, 500)));
  assert.ok(!retry.includes(feedback.slice(0, 501)));
  assert.match(buildIqiyiCoverRetryPrompt(base), /^第一版\n\n上一张图片未通过验收/);
  const iqiyi = buildIqiyiCoverRetryPrompt(base, ["未检测到完整剧名"]);
  assert.match(iqiyi, /未检测到完整剧名/u);
  assert.doesNotMatch(iqiyi, /简短海报文案可以保留/u);
});

test("快手无字变体和火龙榜单图都不会把剧名排进画面", () => {
  const summary = "海边相遇";
  const title = "灯塔之约";
  const variant = buildKuaishouTextlessVariantCoverPrompt({ kind: "episode", variant: 3, summary });
  const ranking = buildHuolongCoverPrompt(
    "ranking",
    { width: 2450, height: 800, title: false, label: "榜单封面" },
    { title, summary },
    "去除招牌",
  );
  assert.match(variant, /竖向构图/);
  assert.match(ranking, /2450×800/);
  assert.match(ranking, /去除招牌/);
  assert.ok(!ranking.includes(title));
});

test("抖音和 QQ 共用长度调整，保留各自用途和重试上下文", () => {
  const input = { text: "短简介", minLength: 101, maxLength: 200 };
  const douyin = buildTextLengthPrompts(
    {
      ...input,
      ...buildDouyinNetdiskSummaryInstructions("新剧", [{ content: "网盘资料" }]),
    },
    "上轮结果",
  );
  const qq = buildTextLengthPrompts({ ...input, ...qqSummaryInstructions });
  assert.equal(douyin.systemPrompt, qq.systemPrompt);
  assert.match(douyin.prompt, /抖音短剧剧情简介/);
  assert.match(douyin.prompt, /网盘资料/);
  assert.match(douyin.prompt, /上轮结果$/);
  assert.match(qq.prompt, /QQ 短剧上剧页/);
  assert.doesNotMatch(qq.prompt, /网盘资料|上轮结果/);
});

test("淘宝分集概括区分缺失、主简介和补充资料", () => {
  const task = { originalTitle: "新剧", baiduPanResourceLink: "链接", episodeCount: 80 };
  const missing = buildTaobaoEpisodeMetadataPrompts(task, 5, 8);
  assert.match(missing.prompt, /第5集到第8集/);
  assert.match(missing.prompt, /任务未提供简介/);
  const full = buildTaobaoEpisodeMetadataPrompts({ ...task, summary: " 主简介 " }, 5, 8, "资料");
  assert.match(full.prompt, /主要依据）：主简介\n补充剧情资料：资料/);
  assert.doesNotMatch(full.prompt, /任务未提供简介/);
});

test("拼多多保留自定义模板变量，通用规则只补一次", () => {
  const instructions = withPinduoduoSafetyInstructions("检查结尾");
  assert.equal(instructions, commonContentSafetyInstructions + "\n检查结尾");
  assert.equal(withPinduoduoSafetyInstructions(instructions), instructions);
  const input = {
    url: "video",
    instructions,
    coverage: "均匀取样",
    transcript: "",
    observations: ["结尾画面"],
    transitionLabels: [],
    alignment: [],
    speechChecks: [],
  };
  const custom = buildPinduoduoReviewPrompts({
    ...input,
    template: "{{video_url}} / {{metadata}} / {{observations}}",
  });
  assert.ok(custom.prompt.startsWith("video / 均匀取样 / 结尾画面"));
  assert.match(custom.prompt, /音频未完成检查/);
  assert.ok(custom.prompt.includes(instructions));
  const fallback = buildPinduoduoReviewPrompts({ ...input, template: " " });
  assert.ok(fallback.prompt.startsWith(PINDUODUO_REVIEW_TEMPLATES[0].prompt));
});
