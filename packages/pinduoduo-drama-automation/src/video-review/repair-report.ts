import {
  buildPinduoduoDialoguePrompts,
  buildPinduoduoRepairReportPrompts,
  pinduoduoRepairActions,
  repairToolDescriptions,
} from "@dramabridge/platform-prompts";
import { repairReplayToken } from "./directories.js";
import { matchedContentTerms, confirmedTermCuts } from "./content-safety.js";
import { canHideCaption, dedupeCaptionFindings, proofreadCaptions, wantsRestoredCaptions } from "./caption-proofreading.js";
import type { MediaTimeline, SpeechCheck, inspectTransitions, alignReading } from "./media-evidence.js";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { runScriptAi, type ScriptAiConfig } from "@dramabridge/drama-script-ai";
import type { VideoStreamMetadata } from "@dramabridge/media-assets";

const finding = z.object({
  status: z.enum(["confirmed", "review"]),
  type: z.string().trim().min(1),
  startSeconds: z.number().nonnegative().nullable(),
  endSeconds: z.number().nonnegative().nullable(),
  evidence: z.string().trim().min(1),
  action: z.string().trim().min(1),
  requiresAudio: z.boolean(),
  spokenQuote: z.string().max(200).optional(),
  captionQuote: z.string().max(200).optional(),
  correctedCaption: z.string().max(80).optional(),
  tool: z.string().optional(),
});
const response = z.object({ findings: z.array(finding) });
type Context = {
  instructions: string;
  metadata: VideoStreamMetadata;
  transcript: string;
  intervalSeconds: number;
  sampleCount: number;
  timeline?: MediaTimeline;
  speechChecks?: SpeechCheck[];
  transitions?: Awaited<ReturnType<typeof inspectTransitions>>;
  alignment?: ReturnType<typeof alignReading>[];
  observations: string[];
  warnings: string[];
};

function timestamp(seconds: number) {
  const tenths = Math.round(seconds * 10);
  return Math.floor(tenths / 600) + ":" + ((tenths % 600) / 10).toFixed(1).padStart(4, "0");
}

export function visualTimelineSummary(timeline: MediaTimeline, directory: string) {
  const spans = (items: {start:number;end:number}[]) => items.slice(0,20).map(span =>
    `[${span.start.toFixed(2)}–${span.end.toFixed(2)} 秒](#replay/${repairReplayToken(directory)}/${span.start.toFixed(2)})`).join("、");
  return ["## 全片画面扫描", `检测到 ${timeline.cuts.length} 个明显切点、${timeline.black.length} 个黑场区间、${timeline.freeze.length} 个持续至少 0.4 秒的低变化区间。低变化也可能是有意停留的镜头，需结合前后动作及对白判断。`,
    timeline.black.length ? "黑场取证：" + spans(timeline.black) : "",
    timeline.freeze.length ? "低变化画面取证：" + spans(timeline.freeze) : "",
  ].filter(Boolean).join("\n\n");
}

export async function writeRepairReport(directory: string, ctx: Context, ai: ScriptAiConfig, signal: AbortSignal) {
  const { metadata, transcript, instructions } = ctx;
  const catalog = new Map(Object.entries(repairToolDescriptions));
  for (const tool of ai.tools ?? []) catalog.set(tool.name, tool.description);
  let findings: z.infer<typeof finding>[];
  let failure = "";
  // Transition contact sheets are relevant when the matched rule asks about continuity.
  const continuity = instructions.includes("【画面拼接】") || !instructions.includes("【");
  try {
    const answer = await runScriptAi({ ...ai, timeoutMs: Math.max(ai.timeoutMs ?? 0, 120000), tools: [], filesystem: undefined, shell: undefined, imageDirectories: undefined }, {
      action: "custom", images: continuity ? ctx.transitions?.images : undefined,
      ...buildPinduoduoRepairReportPrompts(ctx, continuity, catalog),
    }, signal);
    const raw = answer.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    findings = response.parse(JSON.parse(raw)).findings;
    const approvedCaptionQuotes: string[] = [];
    const approvedCorrections = new Map<string, string>();
    // A separate dialogue pass prevents the matched technical rule from crowding out language checks.
    if (ctx.alignment?.length && transcript.trim()) {
      try {
        const language = await runScriptAi({ ...ai, tools: [], filesystem: undefined, shell: undefined, imageDirectories: undefined }, {
          action: "custom",
          ...buildPinduoduoDialoguePrompts(instructions, transcript, ctx.alignment),
        }, signal);
        const extra = response.parse(JSON.parse(language.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""))).findings;
        for (const item of extra) {
          const index = findings.findIndex(existing => item.spokenQuote && existing.spokenQuote === item.spokenQuote);
          if (index < 0) findings.push(item);
          else if (item.status === "confirmed") findings[index] = item;
        }
      } catch (error) {
        signal.throwIfAborted();
        ctx.warnings.push("台词专项检查未完成：" + (error instanceof Error ? error.message : String(error)));
      }
    }
    if (ctx.alignment?.length || transcript.trim()) {
      try {
        const proofreading = await proofreadCaptions({ transcript, instructions, captions: (ctx.alignment ?? []).map(row => ({ seconds: row.seconds, caption: row.caption })) }, ai, signal);
        await writeFile(path.join(directory, "字幕校对.json"), JSON.stringify(proofreading, null, 2));
        approvedCaptionQuotes.push(...proofreading.findings.filter(item => item.status === "confirmed" && item.captionQuote).map(item => item.captionQuote!));
        for (const item of proofreading.findings) if (item.status === "confirmed" && item.captionQuote && item.correctedCaption) approvedCorrections.set(item.captionQuote, item.correctedCaption);
        for (const item of proofreading.findings) {
          const normalize = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");
          const index = findings.findIndex(existing => item.captionQuote && /字幕|错别字/.test(existing.type) &&
            normalize(existing.captionQuote || existing.spokenQuote || "") === normalize(item.captionQuote));
          if (index < 0) findings.push(item);
          else if (item.status === "confirmed") findings[index] = item;
        }
      } catch (error) {
        signal.throwIfAborted();
        ctx.warnings.push("字幕校对未完成：" + (error instanceof Error ? error.message : String(error)));
      }
    }
    for (const item of findings) {
      if (item.status === "confirmed" && (/字幕.*(?:错字|错别字|用字错误)|错别字/.test(item.type) || ["RestoreCaption", "HideCaption"].includes(item.tool || ""))) {
        if (canHideCaption(item, { transcript, instructions, captions: ctx.alignment ?? [] }, approvedCaptionQuotes)) {
          item.requiresAudio = false;
          const corrected = approvedCorrections.get(item.captionQuote!);
          if (wantsRestoredCaptions(instructions)) {
            if (!corrected) { item.status = "review"; item.tool = "RequestReview"; item.action = pinduoduoRepairActions.unverifiedCorrection; }
            else { item.tool = "RestoreCaption"; item.correctedCaption = corrected; item.action = pinduoduoRepairActions.restoreCaption; }
          } else { item.tool = "HideCaption"; item.action = pinduoduoRepairActions.hideCaption; }
        } else {
          item.status = "review"; item.tool = "RequestReview";
          item.action = pinduoduoRepairActions.unverifiedCaption;
        }
      }
      if (item.startSeconds === null || item.endSeconds === null || item.endSeconds <= item.startSeconds || item.endSeconds > metadata.durationSeconds) {
        item.startSeconds = item.endSeconds = null;
        item.status = "review";
      }
      if (item.requiresAudio && ctx.timeline && item.startSeconds !== null && item.endSeconds !== null) {
        const nearby = (ctx.alignment ?? []).filter(row => row.caption && row.seconds >= item.startSeconds! - 0.1 && row.seconds <= item.endSeconds! + 0.1);
        if (nearby.length) {
          const row = nearby.find(row => row.correspondence !== "文字一致") ?? nearby[0]!;
          item.evidence = `${row.seconds} 秒原帧读作「${row.caption}」，同时间转写「${row.cues.map(c => c.text).join(" / ") || "无覆盖"}」。${row.correspondence}，${row.probableSpeech ? "检测到疑似语音活动" : "未检出语音活动"}。`;
        }
      }
      const quote = item.spokenQuote?.trim();
      const plain = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");
      const windowCues = (ctx.timeline?.cues ?? []).filter(cue => item.startSeconds !== null && item.endSeconds !== null &&
        cue.end >= item.startSeconds && cue.start <= item.endSeconds && quote && plain(quote).includes(plain(cue.text)));
      const multiCueMatch = quote && windowCues.length > 1 && plain(windowCues.map(cue => cue.text).join("")).includes(plain(quote)) &&
        windowCues.every(cue => (ctx.alignment ?? []).some(row => row.seconds >= cue.start && row.seconds <= cue.end &&
          row.probableSpeech && !row.quiet && plain(row.caption).includes(plain(cue.text))));
      const corroborated = quote && (multiCueMatch || (ctx.alignment ?? []).some(row => row.probableSpeech && !row.quiet &&
        row.caption.includes(quote) && row.cues.some(cue => cue.text.includes(quote) && item.startSeconds !== null && item.endSeconds !== null &&
        cue.end >= item.startSeconds && cue.start <= item.endSeconds && row.seconds >= item.startSeconds && row.seconds <= item.endSeconds)));
      if ((item.requiresAudio && !corroborated) || /字幕.{0,8}(模糊|可读性|偏小|过小|不清)/.test(item.type)) item.status = "review";
    }
  } catch (error) {
    signal.throwIfAborted();
    failure = pinduoduoRepairActions.missingConclusion;
    ctx.warnings.push(failure + " " + (error instanceof Error ? error.message : String(error)));
    await ai.onTrace?.("报告生成失败", ctx.warnings[ctx.warnings.length - 1]!);
    findings = [];
  }
  // A sampled subtitle establishes its presence at that instant, not its duration or the intended edit.
  const aligned = ctx.alignment ?? [];
  const audioRows = aligned.filter(row => row.caption && (row.quiet || ctx.timeline?.hasAudio === false));
  for (const row of audioRows) {
    const note = row.quiet ? `音轨在 ${row.quiet.start.toFixed(2)}–${row.quiet.end.toFixed(2)} 秒低于 -50 dB` : "原片没有音轨";
    if (!findings.some(f => f.evidence.includes(row.caption) && f.evidence.includes(note))) {
      findings.push({ type: "对白字幕与音轨", status: "review", startSeconds: row.seconds, endSeconds: row.seconds,
        evidence: `${row.seconds} 秒显示「${row.caption}」，${note}。`, action: pinduoduoRepairActions.checkNarration,
        requiresAudio: true });
    }
  }
  // A clip boundary can truncate an utterance even when VAD and both transcriptions detect speech.
  for (const row of aligned.filter(row => row.seconds <= 1 || row.seconds >= metadata.durationSeconds - 1)) {
    if (!row.caption || !row.cues.length || !row.probableSpeech || row.correspondence === "文字一致") continue;
    const localCue = ctx.speechChecks?.flatMap(check => check.cues).find(cue => cue.start <= row.seconds && cue.end >= row.seconds);
    const plain = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");
    if (!localCue || plain(localCue.text) === plain(row.caption) || plain(localCue.text).length >= plain(row.caption).length) continue;
    const start = row.cues[0]!.start, end = row.cues[row.cues.length - 1]!.end;
    if (findings.some(item => item.requiresAudio && item.startSeconds !== null && item.endSeconds !== null &&
      item.startSeconds <= row.seconds + 0.1 && item.endSeconds >= row.seconds - 0.1)) continue;
    findings.push({ type: "片段边界字幕与对白范围", status: "review", startSeconds: start, endSeconds: Math.min(end, metadata.durationSeconds),
      evidence: `${row.seconds} 秒原帧读作「${row.caption}」。整段转写「${row.cues.map(c => c.text).join(" ")}」，局部复识「${localCue.text}」，该点有疑似语音活动。`,
      action: pinduoduoRepairActions.checkBoundaries, requiresAudio: true });
  }
  findings = dedupeCaptionFindings(findings);
  // Explicit operational terms cannot disappear through the model's semantic judgment.
  const confirmedQuotes = findings.filter(item => item.status === "confirmed" &&
    /不礼貌|贬损|羞辱|辱骂|脏话|不良言论|侮辱|人身攻击/.test(item.type)).map(item => item.spokenQuote || "").filter(Boolean);
  for (const cut of confirmedTermCuts(ctx.timeline?.cues ?? [], aligned, metadata.durationSeconds, confirmedQuotes)) {
    // Replace conflicting/duplicate language edits for this cue, preserving unrelated findings.
    findings = findings.filter(item => !(item.startSeconds !== null && item.endSeconds !== null &&
      item.startSeconds <= cut.cue.end && item.endSeconds >= cut.cue.start &&
      ((item.spokenQuote && item.spokenQuote.replace(/[\s\p{P}\p{S}]/gu, "").includes(cut.cue.text.replace(/[\s\p{P}\p{S}]/gu, ""))) || (matchedContentTerms(item.evidence).length &&
        /词项|台词|字幕|辱骂|不良言论/.test(item.type)))));
    findings.push({ type: cut.terms.length ? "运营明确词项" : "已核实不当台词", status: "confirmed", startSeconds: cut.start, endSeconds: cut.end,
      evidence: `原帧 ${cut.captionSeconds.join("、")} 秒字幕与 ${cut.cue.start}–${cut.cue.end} 秒同期转写均为「${cut.cue.text}」，${cut.terms.length ? "命中" + cut.terms.map(term => `「${term}」`).join("、") : "已确认属于运营要求处理的不当台词"}，有疑似语音活动。`,
      action: pinduoduoRepairActions.cutDialogue(cut),
      requiresAudio: true, spokenQuote: cut.cue.text, tool: "CutSegment" });
  }
  const termEvidence = [
    ...(ctx.timeline?.cues ?? []).map(cue => ({ start: cue.start, end: cue.end, text: cue.text, source: "对白转写" })),
    ...aligned.filter(row => row.caption).map(row => ({ start: row.seconds, end: row.seconds, text: row.caption, source: "原帧字幕" })),
  ];
  for (const row of termEvidence) {
    const terms = matchedContentTerms(row.text);
    if (!terms.length) continue;
    const overlaps = (item: z.infer<typeof finding>) => item.startSeconds !== null && item.endSeconds !== null &&
      item.startSeconds <= row.end && item.endSeconds >= row.start;
    // Merge only into another mandatory-term entry; unrelated findings do not satisfy this check.
    const existing = findings.find(item => item.type === "运营明确词项" && overlaps(item) && terms.every(term => item.evidence.includes(`「${term}」`)));
    const evidence = `${row.source} ${row.start.toFixed(2)}–${row.end.toFixed(2)} 秒「${row.text}」，命中${terms.map(term => `「${term}」`).join("、")}。`;
    if (existing) { existing.evidence += " " + evidence; continue; }
    findings.push({ type: "运营明确词项", status: "review", startSeconds: row.start, endSeconds: row.end,
      evidence, action: pinduoduoRepairActions.checkContent, requiresAudio: true });
  }
  const confirmed = findings.filter(item => item.status === "confirmed").length;
  const identity = instructions.split("\n")[0] || "改剧分析";
  const requirements = instructions.split("\n").find(line => line.startsWith("通用成片要求："))?.slice(7) || "";
  const gaps = ctx.warnings.filter(line => line.includes("秒画面分析未完成"));
  const coverage = { intervalSeconds: ctx.intervalSeconds, sampleCount: ctx.sampleCount, hasTranscript: !!transcript.trim(), gaps };
  const specs = [
    { name: "分辨率", actual: `${metadata.width} × ${metadata.height}`, target: "≥1080P", applicable: requirements.includes("≥1080P"), meets: Math.min(metadata.width, metadata.height) >= 1080 },
    { name: "视频平均码率", actual: `${(metadata.videoBitrateKbps / 1000).toFixed(3)} Mbps`, target: "≥6 Mbps", applicable: requirements.includes("≥6 Mbps"), meets: metadata.bitrateSource === "estimated" ? null : metadata.videoBitrateKbps >= 6000 },
    { name: "时长", actual: `${metadata.durationSeconds.toFixed(2)} 秒`, target: "≥30 秒", applicable: requirements.includes("≥30 秒"), meets: metadata.durationSeconds >= 30 },
  ].map(({ applicable, meets, ...item }) => ({ ...item, target: applicable ? item.target : "见运营要求", status: !applicable || meets === null ? "review" : meets ? "pass" : "fail" }));
  const feedback = instructions.split("\n").find(line => line.startsWith("平台反馈"))?.split("）：").slice(1).join("）：") || "";
  const toolPlan = findings.map((item, index) => ({
    finding: index + 1, tool: item.status === "confirmed" && item.tool && catalog.has(item.tool) ? item.tool : "RequestReview",
    start: item.startSeconds, end: item.endSeconds, instruction: item.action,
  }));
  const missingEvidence = ctx.warnings.some(w => /原帧复核未完成|时间轴证据不完整|秒画面分析未完成|台词专项检查未完成|字幕校对未完成/.test(w));
  if (missingEvidence) toolPlan.push({ finding: 0, tool: "RequestReview", start: null, end: null, instruction: pinduoduoRepairActions.missingEvidence });
  const normalize = specs.filter(item => item.status === "fail" && ["分辨率","视频平均码率"].includes(item.name));
  if (normalize.length) toolPlan.push({ finding: 0, tool: "NormalizeDelivery", start: null, end: null,
    instruction: pinduoduoRepairActions.normalize(normalize) });
  if (failure || specs.some(item => item.name === "时长" && item.status === "fail"))
    toolPlan.push({ finding: 0, tool: "RequestReview", start: null, end: null, instruction: failure || pinduoduoRepairActions.checkDuration });
  if (feedback && !findings.length && !failure && !toolPlan.some(step => step.tool === "RequestReview"))
    toolPlan.push({ finding: 0, tool: "RequestReview", start: null, end: null, instruction: pinduoduoRepairActions.checkFeedback });
  if (!toolPlan.length) toolPlan.push({ finding: 0, tool: "RequestReview", start: null, end: null, instruction: failure || pinduoduoRepairActions.reviewSource });
  const report = { schemaVersion: 2, toolPlan, identity, feedback, specs, requirements, metadata, coverage, alignment: aligned, speechChecks: ctx.speechChecks ?? [], transitionWindows: ctx.transitions?.labels ?? [], timelineFile: ctx.timeline ? "media-timeline.json" : null, confirmed, findings, failure };
  const pending = findings.length - confirmed;
  const text = [
    "# 改剧分析", identity, feedback ? "平台反馈：" + feedback : "",
    `**原片规格 ${specs.filter(item => item.status === "fail").length} 项未达标。内容检查${failure ? "未完成。" : `已定位 ${confirmed} 处问题，另有 ${pending} 处需要回放。`}**`, failure,
    "## 本集分析规则", instructions,
    ...(failure ? ["## 已记录的取样观察（待复核）", ...ctx.observations] : []),
    "## 原片规格", "| 项目 | 实测 | 运营要求 | 结果 |\n| --- | --- | --- | --- |\n" + specs.map(item => `| ${item.name} | ${item.actual} | ${item.target} | ${item.status === "pass" ? "达标" : item.status === "fail" ? "未达标" : "待核实"} |`).join("\n"),
    requirements,
    ...(["confirmed", "review"] as const).flatMap(status => {
      const items = findings.filter(item => item.status === status);
      if (!items.length) return [];
      return [status === "confirmed" ? "## 已定位的内容问题" : "## 需要回放确认", ...items.map(item => {
        const when = item.startSeconds === null || item.endSeconds === null ? "时间未定位" : "约 " + timestamp(item.startSeconds) + "–" + timestamp(item.endSeconds);
        return `**${findings.indexOf(item) + 1}. ${when} · ${item.type}**${item.startSeconds === null || !ctx.timeline ? "" : " · [原声回放](#replay/" + repairReplayToken(directory) + "/" + item.startSeconds.toFixed(1) + ")"}\n\n${item.evidence}\n\n${status === "confirmed" ? "处理建议" : "复核"}：${item.action}`;
      })];
    }),
    "## 工具调用计划", ...toolPlan.map(step => `- ${step.finding ? "问题 " + step.finding + " · " : ""}${step.tool} · ${step.instruction}`),
    ctx.timeline ? visualTimelineSummary(ctx.timeline, directory) : "",
    ...(ctx.timeline ? ["## 原帧字幕与对白对照", `音轨：${ctx.timeline.hasAudio ? "存在" : "缺失"}。识别 ${ctx.timeline.cues.length} 段对白，检测到 ${ctx.timeline.silence.length} 个近静音区间；复核 ${aligned.length} 个原片时间点。`,
      ...aligned.filter(row => row.caption || row.visual).map(row => `- ${row.seconds.toFixed(1)} 秒 · [原声回放](#replay/${repairReplayToken(directory)}/${row.seconds.toFixed(1)}) · 字幕「${row.caption || "未读出"}」 · 同时段转写「${row.cues.map(c => c.text).join(" / ") || "无"}」 · ${row.probableSpeech ? "检测到疑似语音活动" : "未检出语音活动"} · ${row.correspondence}。${row.visual}`)] : []),
    ...(ctx.speechChecks?.length ? ["## 疑点原声复识", ...ctx.speechChecks.map(check =>
      `- ${check.start.toFixed(2)}–${check.end.toFixed(2)} 秒 · ${check.cues.map(c => c.start.toFixed(2) + "–" + c.end.toFixed(2) + " 秒「" + c.text + "」").join("，") || "此片段未识别出对白"}`)] : []),
    ...ctx.warnings.filter(w => w.includes("时间轴证据") || w.includes("原帧复核") || w.includes("局部转写")),
    "## 检查范围", `每 ${ctx.intervalSeconds} 秒抽一张画面，共 ${ctx.sampleCount} 张。${coverage.hasTranscript ? "有对白转写，音画同步仍需回放确认。" : "没有对白转写，涉及声音的问题需要听原片。"}`, ...gaps,
  ].filter(Boolean).join("\n\n");
  await writeFile(path.join(directory, "repair-report.json"), JSON.stringify(report, null, 2), "utf8");
  return { text };
}
