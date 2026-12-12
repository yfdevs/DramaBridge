import {
  buildPinduoduoContactSheetPrompts,
  buildPinduoduoReviewPrompts,
  pinduoduoReviewToolDescriptions,
  pinduoduoSamplingNote,
  withPinduoduoSafetyInstructions,
} from "@dramabridge/platform-prompts";
import { recheckSpeechWindows, type SpeechCheck, inspectTransitions, inspectAudioWindow, measureTimeline, inspectionTimes, readTimedFrames, alignReading, type MediaTimeline } from "./media-evidence.js";
import { traceRepair } from "./trace.js";
import { writeRepairReport } from "./repair-report.js";
import { copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import path from "node:path";
import sharp, { type OverlayOptions } from "sharp";
import { runScriptAi, runToolProcess, readToolImage, type ScriptAiTool } from "@dramabridge/drama-script-ai";
import { readVideoStreamMetadata, resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { downloadReviewVideo, validateReviewUrl } from "./download.js";
import type { PinduoduoReviewEvidence, PinduoduoVideoReviewInput, PinduoduoVideoReviewOptions, PinduoduoVideoReviewResult } from "./types.js";
export * from "./types.js";
export { repairReplayToken } from "./directories.js";
export * from "./prompts.js";
export { validateReviewUrl, downloadReviewVideo } from "./download.js";

export async function reviewPinduoduoDramaVideo(input: PinduoduoVideoReviewInput, options: PinduoduoVideoReviewOptions): Promise<PinduoduoVideoReviewResult> {
  const started = Date.now(), id = randomUUID();
  const sourceUrl = options.localVideo ? pathToFileURL(options.localVideo).href : validateReviewUrl(input.url).href;
  if (!path.isAbsolute(options.outputRoot)) throw new Error("请先配置有效的运行数据目录");
  if ((input.promptTemplate?.length ?? 0) > 20000 || (input.instructions?.length ?? 0) > 12000) throw new Error("提示词或补充要求过长");
  const instructions = withPinduoduoSafetyInstructions(input.instructions);
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(20 * 60 * 1000)]) : AbortSignal.timeout(20 * 60 * 1000);
  const directory = options.dedicatedOutput ? options.outputRoot : path.join(options.outputRoot, `video-review-${id}`);
  await mkdir(directory, { recursive: true });
  if (options.evidenceOnly) options = { ...options, ai: traceRepair(directory, options.ai) };
  const warnings: string[] = [], evidence: PinduoduoReviewEvidence[] = [];
  const step = async <T>(stepId: string, title: string, work: () => Promise<T>) => {
    const start = Date.now(); options.onStep?.({ id: stepId, title, status: "running" });
    try { const result = await work(); options.onStep?.({ id: stepId, title, status: "completed", elapsedMs: Date.now() - start }); return result; }
    catch (error) { options.onStep?.({ id: stepId, title, status: "failed", detail: error instanceof Error ? error.message : String(error), elapsedMs: Date.now() - start }); throw error; }
  };
  const video = path.join(directory, "source.mp4");
  if (options.localVideo) {
    const local = options.localVideo;
    await step("source", "读取本地原片", () => copyFile(local, video));
  } else {
    await step("download", "下载视频", () => downloadReviewVideo(sourceUrl, video, signal));
  }
  const metadata = await step("inspect", "读取视频信息", () => readVideoStreamMetadata(video, signal));
  if (metadata.durationSeconds > 1200) throw new Error("目前支持 20 分钟以内的视频，请分段分析");
  const intervalSeconds = Math.max(0.5, Math.ceil(metadata.durationSeconds / 240 * 10) / 10);
  const framesDirectory = path.join(directory, "frames");
  await mkdir(framesDirectory);
  const ffmpeg = resolveFfmpegExecutablePath();
  const media = async (args: string[]) => {
    const result = await runToolProcess(ffmpeg, ["-hide_banner", "-nostdin", "-y", "-v", "error", ...args], { cwd: directory, signal, timeoutMs: 300000 });
    if (result.exitCode !== 0) throw new Error(`视频处理失败：${result.stderr.slice(-1500) || "无法解码视频"}`);
    return result;
  };
  await step("sample", "提取带时间位置的画面", () => media(["-i", video, "-vf", `fps=fps=1/${intervalSeconds}:start_time=0,scale=240:-2`, "-frames:v", "240", "-q:v", "5", path.join(framesDirectory, "frame_%05d.jpg")]));
  const frames = (await readdir(framesDirectory)).filter(name => /^frame_\d+\.jpg$/.test(name)).sort();
  if (!frames.length) throw new Error("未能提取画面，请确认链接指向可播放的视频");
  await step("sheets", "整理取样画面", async () => {
    for (let offset = 0; offset < frames.length; offset += 12) {
      signal.throwIfAborted();
      const batch = frames.slice(offset, offset + 12), cellWidth = 240, cellHeight = 444;
      const layers: OverlayOptions[] = [];
      for (let i = 0; i < batch.length; i++) {
        const left = (i % 3) * cellWidth, top = Math.floor(i / 3) * cellHeight;
        const pixels = await sharp(path.join(framesDirectory, batch[i]!)).resize(cellWidth, cellHeight - 26, { fit: "contain", background: "#ffffff" }).jpeg({ quality: 65 }).toBuffer();
        const timestamp = ((offset + i) * intervalSeconds).toFixed(1);
        const label = Buffer.from(`<svg width="240" height="26"><rect width="240" height="26" fill="white"/><text x="8" y="18" font-size="14" fill="black">~${timestamp}s</text></svg>`);
        layers.push({ input: label, left, top }, { input: pixels, left, top: top + 26 });
      }
      const file = path.join(directory, `samples-${Math.floor(offset / 12) + 1}.jpg`);
      await sharp({ create: { width: cellWidth * 3, height: cellHeight * Math.ceil(batch.length / 3), channels: 3, background: "#ffffff" } }).composite(layers).jpeg({ quality: 55 }).toFile(file);
      const image = await readToolImage(file, [directory]);
      evidence.push({ id: `sheet-${offset}`, file, startSeconds: offset * intervalSeconds, endSeconds: Math.min(metadata.durationSeconds, (offset + batch.length) * intervalSeconds), thumbnail: `data:${image.mimeType};base64,${image.data}` });
    }
  });
  let transcript = "";
  options.onStep?.({ id: "audio", title: "识别视频对白", status: "running" });
  try {
    if (!options.transcribe) throw new Error("未提供语音识别服务");
    transcript = await options.transcribe(video, path.join(directory, "transcript"), signal);
    if (!transcript.trim()) throw new Error("未识别到可用对白");
    await writeFile(path.join(directory, "transcript.txt"), transcript, "utf8");
    options.onStep?.({ id: "audio", title: "识别视频对白", status: "completed" });
  } catch (error) {
    signal.throwIfAborted();
    const detail = `音频未完成检查：${error instanceof Error ? error.message : String(error)}`;
    warnings.push(detail); options.onStep?.({ id: "audio", title: "识别视频对白", status: "warning", detail });
  }
  const coverage = JSON.stringify({ ...metadata, intervalSeconds, sampleCount: frames.length, audioReviewed: !!transcript, note: pinduoduoSamplingNote });
  const observations: string[] = [];
  for (let i = 0; i < evidence.length; i++) {
    const sheet = evidence[i]!;
    const observed = await step(`vision-${i}`, `查看画面 ${i + 1} / ${evidence.length}`, async () => {
      const image = await readToolImage(sheet.file, [directory]);
      const inspect = (budget: number, brief: boolean) => runScriptAi({ ...options.ai, tools: undefined, filesystem: undefined, shell: undefined, imageDirectories: undefined, maxTokens: budget }, {
        action: "custom", images: [image],
        ...buildPinduoduoContactSheetPrompts(sheet, coverage, brief, instructions),
      }, signal);
      const budget = Math.max(options.ai.maxTokens ?? 4096, 4096);
      try { return await inspect(budget, false); }
      catch (error) {
        signal.throwIfAborted();
        if (!options.evidenceOnly || !(error instanceof Error) || !error.message.includes("输出达到上限")) throw error;
        return inspect(Math.min(budget * 2, 32768), true);
      }
    }).catch(error => {
      signal.throwIfAborted();
      if (!options.evidenceOnly || !(error instanceof Error) || !/输出达到上限|超时/.test(error.message)) throw error;
      const detail = `约 ${sheet.startSeconds.toFixed(1)}–${sheet.endSeconds.toFixed(1)} 秒画面分析未完成，需人工复核。`;
      warnings.push(detail);
      options.onStep?.({ id: `vision-${i}`, title: `查看画面 ${i + 1} / ${evidence.length}`, status: "warning", detail });
      return { text: detail };
    });
    observations.push(`[${sheet.startSeconds.toFixed(1)}–${sheet.endSeconds.toFixed(1)}s]\n${observed.text}`);
  }

  const tools: ScriptAiTool[] = [
    { name: "InspectVideo", description: pinduoduoReviewToolDescriptions.InspectVideo, parameters: { type: "object", properties: {}, additionalProperties: false }, execute: async () => ({ text: coverage }) },
    { name: "SampleVideoFrames", description: pinduoduoReviewToolDescriptions.SampleVideoFrames, parameters: { type: "object", properties: {}, additionalProperties: false }, execute: async () => ({ text: JSON.stringify(evidence.map(({ thumbnail: _thumbnail, ...item }) => item)) }) },
    { name: "AudioTranscribe", description: pinduoduoReviewToolDescriptions.AudioTranscribe, parameters: { type: "object", properties: {}, additionalProperties: false }, execute: async () => ({ text: transcript || warnings.join("\n"), isError: !transcript }) },
  ];
  await writeFile(path.join(directory, "observations.txt"), observations.join("\n\n"), "utf8");
  if (options.evidenceOnly) await writeFile(path.join(directory, "本次分析规则.txt"), instructions, "utf8");
  let toolSequence = 0;
  const toolIds = new Map<string, string>();
  let timeline: MediaTimeline | undefined;
  let speechChecks: SpeechCheck[] = [];
  let transitions: Awaited<ReturnType<typeof inspectTransitions>> = { images: [], labels: [] };
  let alignment: ReturnType<typeof alignReading>[] = [];
  {
    try {
      timeline = await step("timeline", "扫描音轨静音、黑场与镜头变化", () => measureTimeline(video, metadata.durationSeconds, transcript, signal));
      await writeFile(path.join(directory, "media-timeline.json"), JSON.stringify(timeline, null, 2));
      const times = inspectionTimes(timeline, metadata.durationSeconds);
      const readings = await step("cross-check", "对齐原帧字幕、对白与音轨", () =>
        readTimedFrames(video, times, directory, instructions, options.ai, signal,
          (batch, total) => options.onStep?.({ id: "cross-check", title: `复核原片画面 ${batch} / ${total}`, status: "running" }),
          detail => { warnings.push(detail); options.onStep?.({ id: "frame-gap", title: "原帧证据缺失", status: "warning", detail }); }));
      const measured = timeline;
      alignment = readings.map(r => alignReading(r, measured));
      if (options.transcribe && transcript && measured.hasAudio && alignment.some(r => r.caption && r.correspondence !== "文字一致")) {
        const transcribe = options.transcribe;
        speechChecks = await step("speech-check", "截取原声复识字幕差异", () => recheckSpeechWindows(directory, metadata.durationSeconds, alignment, transcribe, signal,
          detail => { warnings.push(detail); options.onStep?.({ id:"speech-gap", title:"局部转写未完成", status:"warning", detail }); }));
      }
      if (measured.cuts.length) transitions = await step("motion", "复核切点前后的连续画面", () => inspectTransitions(video,measured,metadata.durationSeconds,directory,signal));
      tools.push({ name: "InspectAudioWindow", description: pinduoduoReviewToolDescriptions.InspectAudioWindow, parameters: { type: "object",
        properties:{start:{type:"number"},end:{type:"number"}},required:["start","end"],additionalProperties:false}, execute: async ({start,end},sig) => {
        if (typeof start !== "number" || typeof end !== "number" || start < 0 || end > metadata.durationSeconds || end <= start || end-start > 20)
          throw new Error("请选择片内不超过 20 秒的有效区间");
        return inspectAudioWindow(video,measured,start,end,directory,sig);
      } });
    } catch (error) {
      signal.throwIfAborted();
      warnings.push("时间轴证据不完整：" + (error instanceof Error ? error.message : String(error)));
    }
  }
  if (!alignment.length && evidence.length && warnings.filter(w => w.includes("秒画面分析未完成")).length === evidence.length) throw new Error("拼图和原帧分析均未完成，请检查模型后重试");
  const report = options.evidenceOnly
    ? await step("report", "生成改剧报告", () => writeRepairReport(directory, { instructions, metadata, transcript, intervalSeconds, sampleCount: frames.length, observations, warnings, timeline, alignment, transitions, speechChecks }, options.ai, signal))
    : await step("report", "生成分析报告", () => runScriptAi({ ...options.ai, tools: [...tools, ...(options.ai.tools ?? [])], filesystem: { writableDirectories: [directory] }, shell: { cwd: directory }, imageDirectories: [directory], onEvent: event => {
    options.ai.onEvent?.(event);
    if (event.type === "tool-start") { const toolId = `tool-${++toolSequence}`; toolIds.set(event.name!, toolId); options.onStep?.({ id: toolId, title: event.name!, status: "running", detail: event.text }); }
    if (event.type === "tool-end") options.onStep?.({ id: toolIds.get(event.name!)!, title: event.name!, status: event.isError ? "warning" : "completed", detail: event.text, elapsedMs: event.elapsedMs });
  } }, {
    action: "custom", images: transitions.images,
    ...buildPinduoduoReviewPrompts({
      template: input.promptTemplate, url: sourceUrl, instructions, coverage,
      transcript, observations, transitionLabels: transitions.labels, alignment, speechChecks, timeline,
    }),
  }, signal));
  const reportPath = path.join(directory, "report.md");
  await writeFile(reportPath, report.text, "utf8");
  const result: PinduoduoVideoReviewResult = { id, sourceUrl, directory, reportPath, report: report.text, transcript, audioReviewed: !!transcript, durationSeconds: metadata.durationSeconds, width: metadata.width, height: metadata.height, intervalSeconds, sampleCount: frames.length, evidence, model: options.ai.model, elapsedMs: Date.now() - started, warnings };
  await writeFile(path.join(directory, "review.json"), JSON.stringify({ ...result, evidence: evidence.map(({ thumbnail: _thumbnail, ...item }) => item) }, null, 2), "utf8");
  signal.throwIfAborted();
  return result;
}
