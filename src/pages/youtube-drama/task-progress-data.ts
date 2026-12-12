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

export function youtubeOverallProgress(task:YoutubeTask){
  const upload=!task.payload.noUpload;
  const episodes=isEpisodeMode(task.payload.mode);
  const steps=[...(upload?["验证登录"]:[]),"下载素材",episodes&&upload?"处理并上传":"处理视频",...(!episodes&&upload?["上传视频"]:[])];
  const stage=youtubeTaskStage(task);
  let done=task.status==="completed"?steps.length:
    stage==="queued"||stage==="authorizing"?0:
    task.status==="downloading"||stage==="downloading"||stage==="waiting_download"||stage==="waiting"?(upload?1:0):
    task.status==="uploading"||stage==="uploading"||stage==="waiting_upload"||stage==="waiting_upload_retry"||stage==="thumbnail"?steps.length-1:
    task.status==="processing"||(stage&&stage!=="queued")?(upload?2:1):0;
  done=Math.max(0,Math.min(steps.length,done));
  const total=task.result?.episodeCount??task.progress?.episodeCount??0;
  const completed=Math.max(0,task.result?.completedEpisodes??0);
  const local=(youtubeTaskPercent(task)??0)/100;
  const processingIndex=upload?2:1;
  const processingParts=episodes?["20% 集数","40% 集数","60% 集数","80% 集数","全部集数"]:
    task.payload.mode==="mute"?["准备片段","移除音轨",...(task.payload.compress?["压缩视频"]:[]),"校验成片"]:
    ["合并素材","提取音轨","分离 20%","分离 40%","分离 60%","分离 80%","完成人声分离","合成成片"];
  let processingFill=0;
  if(episodes)processingFill=total>0?Math.min(0.99,completed/total):0;
  else if(task.payload.mode==="mute"){
    const index=stage==="muting"?1:stage==="compressing"?2:stage==="validating"?processingParts.length-1:0;
    processingFill=Math.min(0.99,(index+local)/processingParts.length);
  }else{
    const merged=stage==="normalizing"?local*0.45:stage==="merging"?0.45+local*0.4:
      stage==="validating"||stage==="checking_timestamps"?0.85+local*0.15:0;
    const value=stage==="extracting"?1+local:stage==="loading_model"?2:
      stage==="separating"?2+local*5:stage==="saving_audio"?7:stage==="remuxing"?7+local:merged;
    processingFill=Math.min(0.99,value/processingParts.length);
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
