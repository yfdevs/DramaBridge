import { isEpisodeMode } from "./task-modes";
import type { YoutubeTask } from "@/platforms/youtube-drama/service";

export function youtubeTaskStage(task: YoutubeTask): string | undefined {
  if (task.status === "completed") return "completed";
  if (task.progress?.stage === "waiting_retry") return task.progress.retryStage;
  if (task.status === "queued") return "queued";
  if (task.status === "downloading") return "downloading";
  if (task.status === "processing" && task.progress?.stage === "downloading") return "waiting_resources";
  return task.progress?.stage;
}

export function youtubeRetryLabel(task: YoutubeTask, now = Date.now()) {
  if (task.status !== "queued" || !task.retry_at || !task.auto_retry_count || !task.progress?.retryLimit) return "";
  const seconds = Math.ceil((Date.parse(task.retry_at) - now) / 1000);
  const when = seconds > 0 ? `${seconds} 秒后` : "排队中";
  return `自动重试 ${task.auto_retry_count}/${task.progress.retryLimit} · ${when}`;
}

// Successive stages share one progress range, even when a stage is skipped.
const mergeRanges: Record<string, [number, number]> = {
  probing: [0, 5],
  normalizing: [5, 45],
  checking_segments: [45, 50],
  aligning_audio: [50, 65],
  merging: [65, 80],
  validating: [80, 97],
  checking_timestamps: [97, 100],
};

export function youtubeProcessingPercent(task: YoutubeTask) {
  const stage = youtubeTaskStage(task);
  const local = youtubeTaskPercent(task);
  if (!stage || isEpisodeMode(task.payload.mode) || task.status === "completed") return local;
  const range = mergeRanges[stage] ?? (stage === "remuxing" ? [0, 70]
    : stage === "validating_output" ? [70, 100] : undefined);
  if (!range) return local;
  const [start, end] = range;
  const percent = start + (end - start) * (local ?? 0) / 100;
  return local === 100 ? end : Math.min(99.9, percent);
}

function mediaClock(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}

export function youtubeMediaLabel(task: YoutubeTask, label: string) {
  const p = task.progress;
  if (!p?.stage || task.status !== "processing") return label;
  const prefix = (p.mergeAttempt === 2 ? "修复重试 · " : "") +
    ((p.lastAdvanceSeconds ?? 0) >= 30 ? `${Math.floor(p.lastAdvanceSeconds!)} 秒未推进 · ` : "");
  if (p.stage === "repairing") {
    const step = p.repairStep === "verify" ? "校验修复片段" : label;
    return prefix + step + (p.totalItems ? ` · 已完成 ${p.completedItems ?? 0}/${p.totalItems} 集` : "");
  }
  if (p.stage === "aligning_audio" && p.totalItems)
    return `${prefix}${label} · 已完成 ${p.completedItems ?? 0}/${p.totalItems} 集`;
  if (["merging", "validating", "validating_output", "checking_timestamps"].includes(p.stage)
      && p.durationSeconds && p.processedSeconds != null)
    return `${prefix}${label} · ${mediaClock(p.processedSeconds)} / ${mediaClock(p.durationSeconds)}`;
  if (p.stage === "normalizing" && !isEpisodeMode(task.payload.mode) && p.episodeIndex && p.episodeCount)
    return `${prefix}${label} · 第 ${p.episodeIndex}/${p.episodeCount} 集`;
  return prefix + label;
}

export function youtubeOverallProgress(task:YoutubeTask){
  const upload=!task.payload.noUpload;
  const episodes=isEpisodeMode(task.payload.mode);
  const steps=[...(upload?["验证登录"]:[]),"下载素材",episodes&&upload?"处理并上传":"处理视频",...(!episodes&&upload?["上传视频"]:[])];
  const current=youtubeTaskStage(task);
  const stage=current==="waiting_resources" ? task.progress?.resumeStage ?? current : current;
  let done=task.status==="completed"?steps.length:
    stage==="queued"||(stage==="authorizing" && task.status!=="uploading")?0:
    task.status==="downloading"||stage==="downloading"||stage==="waiting_download"||stage==="waiting"?(upload?1:0):
    task.status==="uploading"||stage==="uploading"||stage==="waiting_upload"||stage==="waiting_upload_retry"||stage==="thumbnail"?steps.length-1:
    task.status==="processing"||(stage&&stage!=="queued")?(upload?2:1):0;
  done=Math.max(0,Math.min(steps.length,done));
  const total=task.result?.episodeCount??task.progress?.episodeCount??0;
  const completed=Math.max(0,task.result?.completedEpisodes??0);
  const local=(youtubeProcessingPercent(task)??0)/100;
  const processingIndex=upload?2:1;
  const processingParts=episodes?["20% 集数","40% 集数","60% 集数","80% 集数","全部集数"]:
    task.payload.mode==="mute"?["合并与校验","移除音轨",...(task.payload.compress?["压缩视频"]:[])]:
    ["合并素材","提取音轨","分离 20%","分离 40%","分离 60%","分离 80%","完成人声分离","合成成片"];
  let processingFill=0;
  const merged = stage && mergeRanges[stage] ? local : 0;
  if(episodes)processingFill=total>0?Math.min(0.99,completed/total):0;
  else if(task.payload.mode==="mute"){
    const index=stage==="muting"?1:stage==="compressing"?2:0;
    processingFill=Math.min(0.99,(index+(index ? local : merged))/processingParts.length);
  }else{
    const value=stage==="extracting"?1+local:stage==="loading_model"?2:
      stage==="separating"?2+local*5:stage==="saving_audio"?7:
      stage==="remuxing"||stage==="validating_output"?7+local:merged;
    processingFill=Math.min(0.999,value/processingParts.length);
  }
  const groups=steps.map((label,index)=>{
    const labels=index===processingIndex?processingParts:[label];
    const ratio=index<done?1:index>done?0:index===processingIndex?processingFill:
      (stage==="downloading"||stage==="uploading")?Math.min(0.99,local):0;
    return {label,parts:labels.map((label,part)=>({label,fill:Math.max(0,Math.min(1,ratio*labels.length-part))}))};
  });
  const units=groups.flatMap(group=>group.parts);
  const filled=units.reduce((sum,unit)=>sum+unit.fill,0);
  const overall=groups.reduce((sum,group)=>sum+group.parts.reduce((value,part)=>value+part.fill,0)/group.parts.length,0)/groups.length*100;
  return {steps,done,percent:overall,completed,groups,filled};
}

export function youtubeTaskPercent(task: YoutubeTask): number | null {
  if (task.status === "completed") return 100;
  const progress = task.progress;
  if (task.status === "downloading" && progress?.stage && progress.stage !== "downloading") return null;
  const transferred = progress?.transferredBytes;
  const total = progress?.totalBytes;
  // Native transfer sizes also correct cached percentages from older runtimes.
  if (
    youtubeTaskStage(task) === "downloading" &&
    typeof transferred === "number" &&
    Number.isFinite(transferred) &&
    transferred >= 0 &&
    typeof total === "number" &&
    Number.isFinite(total) &&
    total > 0 &&
    transferred <= total
  ) {
    return (transferred / total) * 100;
  }
  return typeof progress?.percent === "number" && Number.isFinite(progress.percent)
    ? Math.max(0, Math.min(100, progress.percent))
    : null;
}

export function youtubeWorkingStage(stage: string) {
  return !["queued", "waiting", "completed", "paused", "cancelled", "failed", "deleted"].includes(stage) && !stage.startsWith("waiting_");
}

export function youtubeTaskElapsed(task: YoutubeTask, running = true): number | undefined {
  if (!task.timings?.stages && !task.timings?.active) {
    const stage = youtubeTaskStage(task);
    return stage && youtubeWorkingStage(stage) && task.status !== "waiting" ? task.progress?.elapsedSeconds : undefined;
  }
  let total = 0;
  for (const [stage, timing] of Object.entries(task.timings.stages ?? {})) {
    if (youtubeWorkingStage(stage) && Number.isFinite(timing.elapsedSeconds)) total += Math.max(0, timing.elapsedSeconds);
  }
  const active = task.timings?.active;
  if (active && youtubeWorkingStage(active.stage) && ["processing","downloading","uploading"].includes(task.status)) {
    const seconds = ((running ? Date.now() : Date.parse(task.updated)) - Date.parse(active.startedAt)) / 1000;
    if (Number.isFinite(seconds)) total += Math.max(0, seconds);
  }
  return total;
}

export function youtubeBytes(value: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(
    units.length - 1,
    Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)),
  );
  return `${(value / 1024 ** index).toFixed(index ? 2 : 0)} ${units[index]}`;
}

export function youtubeSpeed(value?: string) {
  if (!value) return undefined;
  const bytes = Number(value);
  return value.trim() && Number.isFinite(bytes) && bytes >= 0 ? `${youtubeBytes(bytes)}/s` : value;
}
