export { commonContentSafetyInstructions } from "@dramabridge/platform-prompts";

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
