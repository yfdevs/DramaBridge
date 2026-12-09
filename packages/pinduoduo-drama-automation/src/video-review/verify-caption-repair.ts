import path from "node:path";
import { writeFile } from "node:fs/promises";
import type { ScriptAiConfig } from "@dramabridge/drama-script-ai";
import { readVideoStreamMetadata } from "@dramabridge/media-assets";
import { captionState, cutJoinTimes, retainedOutputSpans, videoFrameTiming } from "./caption-boundaries.js";
import { readTimedFrames, type Reading } from "./media-evidence.js";

export function assessCaptionRepair(rows: Reading[], times: number[], quotes: string[], hidden: { start: number; end: number }[],
  fps: number, playbackScale: number, unexecuted: { start: number; end: number }[] = [], restored: { start: number; end: number; text: string }[] = []) {
  const plain = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");
  const expectedText = (seconds: number) => restored.find(op => Math.round(seconds * fps) >= Math.ceil(op.start * playbackScale * fps - 1e-6) &&
    Math.round(seconds * fps) < Math.ceil(op.end * playbackScale * fps - 1e-6))?.text;
  const insideHidden = (seconds: number) => {
    const frame = Math.round(seconds * fps);
    return hidden.some(op => frame >= Math.ceil(op.start * playbackScale * fps - 1e-6) && frame < Math.ceil(op.end * playbackScale * fps - 1e-6));
  };
  const residual = rows.filter(row => quotes.some(quote => captionState(row, quote) === "target") ||
    (insideHidden(row.seconds) && !!row.caption && plain(row.caption) !== plain(expectedText(row.seconds) || "")));
  const uncertain = rows.filter(row => quotes.some(quote => captionState(row, quote) === "uncertain") ||
    (insideHidden(row.seconds) && row.captionStatus !== "absent" && !row.caption));
  const missingRestored = rows.filter(row => expectedText(row.seconds) && plain(row.caption) !== plain(expectedText(row.seconds)!));
  const gaps = times.filter(time => !rows.some(row => row.seconds === time));
  return { passed: !residual.length && !uncertain.length && !gaps.length && !unexecuted.length && !missingRestored.length && rows.length === times.length,
    residual, uncertain, gaps, unexecuted, missingRestored };
}

export async function verifyCaptionRepair(output: string, directory: string,
  operations: { name: string; start: number; end: number; text?: string; textStart?: number; textEnd?: number }[], quotes: string[], playbackScale: number,
  ai: ScriptAiConfig, signal: AbortSignal, expectedHidden: { start: number; end: number }[] = []) {
  const { fps, duration } = await videoFrameTiming(output, signal), after = await readVideoStreamMetadata(output, signal);
  // Audio padding can extend the container beyond the last video frame.
  const videoDuration = duration ?? after.durationSeconds;
  const cutOps = operations.filter(op => op.name === "CutSegment");
  const hidden = operations.filter(op => op.name === "HideCaption" || op.name === "RestoreCaption").flatMap(op => retainedOutputSpans(op, cutOps));
  const restored = operations.filter(op => op.name === "RestoreCaption" && op.text && op.textStart !== undefined && op.textEnd !== undefined)
    .flatMap(op => retainedOutputSpans({ start: op.textStart!, end: op.textEnd! }, cutOps).map(span => ({ ...span, text: op.text! })));
  const centers = [...cutJoinTimes(cutOps), ...hidden.flatMap(op => [op.start, op.end]), ...restored.flatMap(op => [op.start, op.end])];
  const interiors = hidden.flatMap(op => Array.from({ length: Math.ceil((op.end - op.start) / 0.2) }, (_, i) => op.start + i * 0.2));
  const times = [...new Set([...centers.flatMap(join => {
    const center = Math.round(join * playbackScale * fps), radius = Math.ceil(fps / 4);
    return Array.from({ length: radius * 2 + 1 }, (_, i) => center - radius + i).filter(frame => frame >= 0 && frame / fps < videoDuration - 1e-6)
      .map(frame => Number((frame / fps).toFixed(6)));
  }), ...interiors.map(time => Number((Math.round(time * playbackScale * fps) / fps).toFixed(6)))])].sort((a, b) => a - b);
  const attempts: string[] = [];
  const rows = await readTimedFrames(output, times, directory, "逐字检查切点和字幕裁切区域，不将模糊视为无字幕。", ai, signal, () => {}, warning => attempts.push(warning));
  // Retry missing evidence once; never infer success from an incomplete request.
  const missing = times.filter(time => !rows.some(row => row.seconds === time));
  if (missing.length) rows.push(...await readTimedFrames(output, missing, directory, "逐字检查裁切后的对白字幕；无字幕才标absent。", ai, signal, () => {}, warning => attempts.push(warning)));
  rows.sort((a, b) => a.seconds - b.seconds);
  const unexecuted = expectedHidden.filter(expected => !operations.some(op => (op.name === "HideCaption" || op.name === "RestoreCaption") &&
    op.start <= expected.start + 1e-6 && op.end >= expected.end - 1e-6));
  const result = { schemaVersion: 1, output, fps, times, rows, attempts, restored, ...assessCaptionRepair(rows, times, quotes, hidden, fps, playbackScale, unexecuted, restored) };
  await writeFile(path.join(directory, "成片切点复检.json"), JSON.stringify(result, null, 2));
  return result;
}
