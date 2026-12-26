import { youtubeAccountName } from "@/platforms/youtube-drama/names";
import type { YoutubeTask } from "@/platforms/youtube-drama/service";
import { isEpisodeMode } from "./task-modes";
import { youtubeDuration } from "./task-progress";
import { youtubeModeLabels } from "./task-status";

type Options = YoutubeTask["payload"];
const unknown = "未记录";
const visibility: Record<string, string> = { private: "私密", unlisted: "不公开", public: "公开" };
const toggle = (value?: boolean) => value == null ? unknown : value ? "开启" : "关闭";

export function uploadPlan(p: Options) {
  if (p.noUpload) return "只处理不上传";
  if (p.noUpload == null) return "上传设置未记录";
  if (p.uploadMethod === "browser" && p.rightsManagement === false) return "仅上传，不发布";
  if (p.uploadMethod === "browser" && p.rightsManagement) return "上传并维护版权";
  return "处理并上传";
}

export function taskAccount(p: Options, names?: Map<string, string>) {
  if (p.noUpload) return "不适用";
  return youtubeAccountName(p.accountName || "") || (p.accountId && names?.get(p.accountId)) || p.channelId || p.accountId || unknown;
}

export function taskMode(p: Options) {
  return p.mode ? youtubeModeLabels[p.mode] ?? p.mode : unknown;
}

function Field({ label, value, wide }: { label: string; value: string; wide?: boolean }) {
  return (
    <div className={`flex min-w-0 items-baseline gap-3 ${wide ? "col-span-full" : ""}`}>
      <dt className="w-20 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
}

export function YoutubeTaskOptions({ task }: { task: YoutubeTask }) {
  const p = task.payload;
  const browser = p.uploadMethod === "browser";
  const transferOnly = browser && p.rightsManagement === false;
  const muted = p.mode === "mute" || p.mode === "episodes_mute";
  const count = p.episodeCount === null ? "自动识别" : p.episodeCount ? `${p.episodeCount} 集` : unknown;
  const grid = "grid grid-cols-1 gap-x-4 gap-y-2 text-xs leading-5 @min-[28rem]:grid-cols-2";
  return (
    <section aria-label="任务设置" className="@container shrink-0 space-y-3 border-t pt-4">
      <h3 className="text-sm font-medium">任务设置</h3>
      <dl className={grid}>
        <Field label="处理方式" value={taskMode(p)} />
        <Field label="指定集数" value={count} />
        {muted && <Field label="高画质压缩" value={toggle(p.compress)} />}
        {(p.mode === "merge" || p.mode === "episodes") && <Field label="快速分离" value={toggle(p.fast)} />}
        <Field label="下载时限" value={p.timeoutSeconds ? youtubeDuration(p.timeoutSeconds).replace(/小时0分$/, "小时") : unknown} />
      </dl>
      {p.noUpload !== true && (
        <dl className={`${grid} border-t pt-3`}>
          <Field label="上传方式" value={browser ? "浏览器自动化" : p.uploadMethod === "api" ? "YouTube API" : unknown} />
          <Field label="可见性" value={transferOnly ? "不提交设置" : visibility[p.privacy ?? ""] ?? unknown} />
          <Field label="上传账号" value={youtubeAccountName(p.accountName || "") || p.accountId || unknown} wide />
          {browser && <Field label="频道 ID" value={p.channelId || unknown} wide />}
          {browser && <Field label="版权维护" value={toggle(p.rightsManagement)} />}
          {browser && p.rightsManagement && <Field label="Content ID" value={p.contentIdMatching ? "开启（全球屏蔽）" : toggle(p.contentIdMatching)} />}
          {!transferOnly && <Field label="上传标题" value={isEpisodeMode(p.mode) ? "按集自动生成" : p.title || unknown} wide />}
        </dl>
      )}
      {!p.noUpload && !transferOnly && (
        <details key={task.id} className="text-xs">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">视频描述与标签</summary>
          <dl className={`${grid} mt-2`}>
            <Field label="视频描述" value={p.description == null ? unknown : p.description || "未填写"} wide />
            <Field label="标签" value={p.tags ? p.tags.join("、") || "未填写" : unknown} wide />
          </dl>
        </details>
      )}
    </section>
  );
}
