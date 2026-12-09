import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { runToolProcess, type ScriptAiConfig } from "@dramabridge/drama-script-ai";
import { resolveFfprobeExecutablePath } from "@dramabridge/media-assets";
import { readTimedFrames, type Reading } from "./media-evidence.js";
import { matchedContentTerms } from "./content-safety.js";

export type CaptionState = "target" | "clean" | "uncertain";
export type CutSpan = { start: number; end: number };
const plain = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");
export function similarCaption(left: string, right: string) {
  const a = plain(left), b = plain(right);
  if (Math.min(a.length, b.length) < 8 || Math.abs(a.length - b.length) > 2) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) current[j] = Math.min(current[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = current;
  }
  return previous[b.length]! <= Math.max(1, Math.floor(Math.min(a.length, b.length) * 0.15));
}
export function captionState(row: Reading | undefined, quote: string, allowApproximate = false): CaptionState {
  if (!row || row.captionStatus === "uncertain") return "uncertain";
  const caption = plain(row.caption), target = plain(quote);
  if (caption && (caption.includes(target) || (caption.length >= 4 && target.includes(caption)) ||
    (target.length <= 4 && caption.length >= 2 && target.endsWith(caption)) ||
    matchedContentTerms(quote).some(term => caption.includes(term)) || (allowApproximate && similarCaption(caption, target)))) return "target";
  if (caption || row.captionStatus === "absent") return "clean";
  return "uncertain";
}

export async function videoFrameTiming(source: string, signal: AbortSignal) {
  const result = await runToolProcess(resolveFfprobeExecutablePath(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate,duration", "-of", "json", source], { cwd: path.dirname(source), signal });
  if (result.exitCode !== 0) throw new Error("无法读取视频帧率");
  const stream = JSON.parse(result.stdout).streams?.[0];
  const [n, d] = String(stream?.avg_frame_rate || "0/1").split("/").map(Number);
  const fps = n! / d!;
  if (!Number.isFinite(fps) || fps < 1 || fps > 120) throw new Error("视频帧率无法用于逐帧边界检查");
  const duration = Number(stream?.duration);
  return { fps, duration: Number.isFinite(duration) && duration > 0 ? duration : undefined };
}

export async function videoFrameRate(source: string, signal: AbortSignal) {
  return (await videoFrameTiming(source, signal)).fps;
}

// Searches frame indices; unknown OCR must never be treated as an empty subtitle.
export async function findCaptionBounds(span: CutSpan, duration: number, fps: number,
  read: (frames: number[]) => Promise<CaptionState[]>) {
  const last = Math.max(0, Math.ceil(duration * fps) - 1), cache = new Map<number, CaptionState>();
  const state = async (frame: number) => {
    if (!cache.has(frame)) cache.set(frame, (await read([frame]))[0] ?? "uncertain");
    const value = cache.get(frame)!;
    return value;
  };
  const states = async (frames: number[]) => {
    const missing = frames.filter(frame => !cache.has(frame));
    const values = missing.length ? await read(missing) : [];
    missing.forEach((frame, index) => cache.set(frame, values[index] ?? "uncertain"));
    return Promise.all(frames.map(state));
  };
  let anchor = Math.min(last, Math.floor((span.start + span.end) / 2 * fps));
  if (await state(anchor) !== "target") {
    const candidates = [Math.max(0, anchor - Math.ceil(fps / 4)), Math.min(last, anchor + Math.ceil(fps / 4))];
    const values = await states(candidates);
    const matched = candidates.find((_, index) => values[index] === "target");
    if (matched === undefined) throw new Error("台词中点及相邻帧无法确认目标字幕，不能自动精修");
    anchor = matched;
  }
  const step = Math.max(1, Math.round(fps / 4)), limit = Math.ceil(4 * fps);
  const stable = Math.ceil(fps * 0.35);
  let left = Math.max(0, Math.floor(span.start * fps)), right = Math.min(last, Math.ceil(span.end * fps));
  let leftAnchor = anchor, rightAnchor = anchor;
  while (left > 0) {
    if (anchor - left > limit) throw new Error("目标字幕超出左侧精修范围");
    const frames = Array.from({ length: Math.min(stable, left) + 1 }, (_, i) => Math.max(0, left - i));
    const values = await states(frames);
    const hits = frames.filter((_, i) => values[i] !== "clean");
    if (!hits.length) break;
    leftAnchor = Math.min(leftAnchor, ...hits);
    left = Math.max(0, left - step);
  }
  while (right < last) {
    if (right - anchor > limit) throw new Error("目标字幕超出右侧精修范围");
    const frames = Array.from({ length: Math.min(stable, last - right) + 1 }, (_, i) => right + i);
    const values = await states(frames);
    const hits = frames.filter((_, i) => values[i] !== "clean");
    if (!hits.length) break;
    rightAnchor = Math.max(rightAnchor, ...hits);
    right = Math.min(last, Math.max(right + step, rightAnchor + 1));
  }
  let first = leftAnchor, end = rightAnchor;
  if (left > 0 || await state(left) === "clean") {
    while (first - left > 1) {
      const mid = Math.floor((left + first) / 2);
      if (await state(mid) !== "clean") first = mid; else left = mid;
    }
  } else first = 0;
  if (right < last || await state(right) === "clean") {
    while (right - end > 1) {
      const mid = Math.ceil((right + end) / 2);
      if (await state(mid) !== "clean") end = mid; else right = mid;
    }
  } else right = last + 1;
  return { start: Math.max(0, (first - 2) / fps), end: Math.min(duration, (right + 1) / fps),
    samples: [...cache].map(([frame, state]) => ({ frame, seconds: frame / fps, state })) };
}

export function alignSpeechBounds(span: CutSpan, cues: CutSpan[], cuts: number[], duration: number): CutSpan {
  let { start, end } = span;
  // Never cut a neighbouring sentence in its middle to remove lingering subtitles.
  for (const cue of cues) {
    if (cue.start < start && cue.end > start) start = cue.start;
    if (cue.start < end && cue.end > end) end = cue.end;
  }
  const before = [...cuts].filter(t => t <= start && start - t <= 0.3 && !cues.some(c => c.start < t && c.end > t)).sort((a, b) => b - a)[0];
  const after = [...cuts].filter(t => t >= end && t - end <= 0.3 && !cues.some(c => c.start < t && c.end > t)).sort((a, b) => a - b)[0];
  return { start: Math.max(0, before ?? start), end: Math.min(duration, after ?? end) };
}

export async function refineCaptionCut(source: string, directory: string, span: CutSpan, quote: string,
  duration: number, cues: CutSpan[], cuts: number[], ai: ScriptAiConfig, signal: AbortSignal, preserveAudio = false) {
  await mkdir(directory, { recursive: true });
  const fps = await videoFrameRate(source, signal);
  const readings = new Map<number, Reading>();
  const read = async (frames: number[]) => {
    const missing = frames.filter(frame => !readings.has(frame));
    if (missing.length) {
      const rows = await readTimedFrames(source, missing.map(frame => Number((frame / fps).toFixed(6))), directory,
        "逐字抄录字幕，不判断剧情或道德。特别检查字幕是否仍显示；未看清必须返回 uncertain，确认没有字幕才返回 absent。", ai, signal, () => {}, () => {});
      rows.forEach(row => readings.set(Math.round(row.seconds * fps), row));
    }
    return frames.map(frame => captionState(readings.get(frame), quote, preserveAudio));
  };
  const visual = await findCaptionBounds(span, duration, fps, read);
  const result = preserveAudio ? {
    start: [...cuts].filter(t => t <= visual.start && visual.start - t <= 2).sort((a, b) => b - a)[0] ?? visual.start,
    end: [...cuts].filter(t => t >= visual.end && t - visual.end <= 2).sort((a, b) => a - b)[0] ?? visual.end,
  } : alignSpeechBounds(visual, cues, cuts, duration);
  const retained = [Math.floor(result.start * fps) - 1, Math.ceil(result.end * fps)].filter(frame => frame >= 0 && frame < Math.ceil(duration * fps));
  if ((await read(retained)).some(state => state !== "clean")) throw new Error("切点外仍有目标字幕或无法确认，需要人工复核");
  await writeFile(path.join(directory, "边界证据.json"), JSON.stringify({ quote, original: span, visual, result, fps, readings: [...readings.values()] }, null, 2));
  return { ...result, fps, quote, textStart: Math.min(visual.end, visual.start + 2 / fps), textEnd: Math.max(visual.start, visual.end - 1 / fps) };
}

export function cutJoinTimes(cuts: CutSpan[]) {
  let removed = 0;
  const joined: CutSpan[] = [];
  for (const cut of [...cuts].sort((a, b) => a.start - b.start)) {
    const previous = joined[joined.length - 1];
    if (previous && cut.start <= previous.end) previous.end = Math.max(previous.end, cut.end);
    else joined.push({ ...cut });
  }
  return joined.map(cut => { const time = cut.start - removed; removed += cut.end - cut.start; return time; });
}

export function sourceToOutputTime(seconds: number, cuts: CutSpan[]) {
  let removed = 0, last = 0;
  for (const cut of [...cuts].sort((a, b) => a.start - b.start)) {
    if (seconds >= cut.start && seconds < cut.end) return undefined;
    if (cut.start >= seconds) break;
    removed += Math.max(0, cut.end - Math.max(last, cut.start)); last = Math.max(last, cut.end);
  }
  return seconds - removed;
}

export function retainedOutputSpans(span: CutSpan, cuts: CutSpan[]) {
  const result: CutSpan[] = [];
  let cursor = span.start;
  for (const cut of [...cuts].sort((a, b) => a.start - b.start)) {
    if (cut.end <= cursor) continue;
    if (cut.start >= span.end) break;
    if (cut.start > cursor) {
      const start = sourceToOutputTime(cursor, cuts)!;
      result.push({ start, end: start + cut.start - cursor });
    }
    cursor = Math.max(cursor, cut.end);
    if (cursor >= span.end) return result;
  }
  if (cursor < span.end) {
    const start = sourceToOutputTime(cursor, cuts)!;
    result.push({ start, end: start + span.end - cursor });
  }
  return result;
}
