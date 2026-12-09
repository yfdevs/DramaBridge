import { restoreCaptionInstruction } from "./caption-policy.js";
// Operational screening guidance, not a claim about platform approval.
export const commonContentSafetyInstructions = `通用内容检查（每次分析都执行，不受拒绝原因类型限制）：
结合可辨识字幕、带时间的对白转写和实际画面，查找脏话、辱骂、诅咒、人身攻击、歧视贬损、性羞辱，以及不礼貌、侮辱人格或宣扬不道德行为的内容。例如“他妈的”“傻逼”“断子绝孙”“不下蛋的母鸡”；也要识别没有固定脏字的羞辱、威胁、强迫下跪、欺凌、向人吐口水、侮辱性手势及美化伤害他人的表达。示例不是完整词库，要根据语义和上下文判断。
常见不含脏字的例子：“给脸不要脸”“吃里扒外的人”属于针对人的羞辱，“女人而已”可能表达性别轻视，“你/她什么都不是”可能否定人格。结合针对对象与前后句检查，不因它们是剧中对白就忽略；正常反驳、事实描述、受害者申诉不等于辱骂。引用最短的完整不当句，不把前后正常对白一并认定为问题。
运营明确词项“他妈的”“傻逼”“死”“断子绝孙”“不下蛋的母鸡”必须逐项检查并列入报告，即使是“压得越死”等普通口语、反派台词或非辱骂语境也不能忽略；这是本任务的修改标准，不等同于宣称平台必然判违规。确认原文和范围后，按规则删除命中字幕及对应音频。
记录具体时间、清晰可辨的原字幕或转写、画面动作、针对对象和上下文，说明不当之处。对明确词项以外的表达，根据上下文识别不礼貌、不道德内容，区分角色实施不当行为与剧情批评、制止该行为。谐音、缩写或遮字只有含义清楚时才作为证据，模糊字幕不得补写。
字幕本身的不当内容可按原帧取证，不要求一定有声音；若建议同步删除对应对白，必须另外核实同期音频、原话和起止范围。仅有转写或单帧字幕、范围不明、语境不足时标为待复核，不据此自动删音轨或整段剧情。画面问题须有可见动作证据，不能从字幕推断动作发生。建议分别写明字幕、音频和画面的处理范围，避免只删字幕却留下已核实的不当对白。取样未发现不代表全片无问题。
字幕错别字单独检查：字幕和ASR可能同时出现同音误写，二者一致不能证明字一定正确；结合句意检查，但不能仅凭ASR差异判断字幕有错。填写captionQuote为实际原帧整条字幕。${restoreCaptionInstruction}`;

export const requiredContentTerms = ["他妈的", "傻逼", "死", "断子绝孙", "不下蛋的母鸡"] as const;

export function matchedContentTerms(text: string): string[] {
  const normalized = text.replace(/[\s\p{P}\p{S}]/gu, "");
  return requiredContentTerms.filter(term => normalized.includes(term));
}

type TimedText = { start: number; end: number; text: string };
type CaptionEvidence = { seconds: number; caption: string; probableSpeech: unknown; quiet?: unknown };

// Confirm only when independently read text agrees with the timed transcription.
// Keep uncertain hits in the report, but never let a model turn a confirmed hit into a subtitle-only edit.
export function confirmedTermCuts(cues: TimedText[], captions: CaptionEvidence[], duration: number, confirmedQuotes: string[] = []) {
  const plain = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");
  return cues.flatMap((cue, index) => {
    const terms = matchedContentTerms(cue.text);
    const matches = (row: CaptionEvidence) => plain(row.caption) === plain(cue.text) ||
      (plain(cue.text).length >= 4 && plain(row.caption).includes(plain(cue.text)));
    const rows = captions.filter(row => row.seconds >= cue.start && row.seconds <= cue.end &&
      row.probableSpeech && !row.quiet && (plain(row.caption) === plain(cue.text) ||
        (plain(cue.text).length >= 4 && plain(row.caption).includes(plain(cue.text)))));
    if ((!terms.length && !confirmedQuotes.some(quote => plain(quote) === plain(cue.text) ||
      (plain(cue.text).length >= 4 && plain(quote).includes(plain(cue.text))))) || !rows.length) return [];
    const nearby = captions.filter(row => row.seconds >= cue.start - 1 && row.seconds <= cue.end + 1 && matches(row));
    let first = index, last = index;
    while (first > 0 && cues[first]!.start - cues[first - 1]!.end < 0.4 && nearby.some(row =>
      plain(row.caption).includes(plain(cues.slice(first - 1, last + 1).map(item => item.text).join(""))))) first--;
    while (last + 1 < cues.length && cues[last + 1]!.start - cues[last]!.end < 0.4 && nearby.some(row =>
      plain(row.caption).includes(plain(cues.slice(first, last + 2).map(item => item.text).join(""))))) last++;
    const preceding = cues.slice(0, first).filter(item => item.end <= cues[first]!.start);
    const previous = preceding[preceding.length - 1];
    const next = cues.slice(last + 1).find(item => item.start >= cues[last]!.end);
    // Padding removes subtitle lead/trail without cutting an adjacent recognized utterance.
    const beginning = Math.min(cues[first]!.start, ...nearby.map(row => row.seconds));
    const ending = Math.max(cues[last]!.end, ...nearby.map(row => row.seconds));
    const start = Math.round(Math.max(0, Math.min(beginning, Math.max(beginning - 0.25, previous ? previous.end + 0.01 : 0))) * 1000) / 1000;
    const end = Math.round(Math.min(duration, Math.max(ending, Math.min(ending + 0.25, next ? next.start - 0.01 : duration))) * 1000) / 1000;
    return [{ start, end, cue, terms, captionSeconds: rows.map(row => row.seconds) }];
  });
}
