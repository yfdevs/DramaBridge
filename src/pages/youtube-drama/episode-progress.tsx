import { StatusTag } from "@/components/ui/status-tag";
import { taskStatusTone } from "@/pages/shared/task-status-tone";
import { ManagementTableSkeleton } from "@/pages/shared/management-skeleton";
import { isEpisodeMode } from "./task-modes";
import { StateView } from "@/components/ui/state-view";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell, TableCaption } from "@/components/ui/table";
import type { YoutubeTask } from "@/platforms/youtube-drama/service";
import { youtubeStageLabels } from "./task-progress";

export function YoutubeEpisodeProgress({ task, loading }: { task: YoutubeTask; loading: boolean }) {
  if (!isEpisodeMode(task.payload.mode)) return null;
  const episodes = task.result?.episodes ?? [];
  return (
    <section aria-label="逐集进度" className="flex min-h-48 flex-1 flex-col gap-3">
      <h3 className="text-sm font-medium">逐集进度</h3>
      {!loading && !episodes.length ? (
        <StateView variant={task.status === "failed" ? "error" : "pending"} size="compact" title="暂无逐集进度" description={task.status === "failed" ? "任务失败，尚未记录逐集进度" : "素材下载完成后显示每集处理和上传进度"} />
      ) : (
        <Table aria-busy={loading}>
          <TableCaption className="sr-only">每集标题、当前阶段、阶段进度和上传结果</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">视频标题</TableHead>
              <TableHead scope="col">状态</TableHead>
              <TableHead scope="col">阶段进度</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody data-skeleton-transition>
            {loading && !episodes.length && <ManagementTableSkeleton columns={["w-24", "w-14", "w-10"]} />}
            {episodes.map((episode) => {
              const done = ["completed", "skipped"].includes(episode.status);
              const current = episode.index === task.progress?.episodeIndex;
              const status = done
                ? task.payload.noUpload ? "已处理" : episode.status === "skipped" ? "已上传，已跳过" : "已上传"
                : current && task.status === "paused" ? "已暂停"
                : current && task.status === "cancelled" ? "已取消"
                : current && task.status === "queued" && task.retry_at ? "等待自动重试"
                : episode.status === "queued" ? "等待处理"
                : episode.status === "failed" ? "失败"
                : youtubeStageLabels[episode.stage ?? ""] ?? "处理中";
              const tone = done ? "success"
                : current && (task.status === "paused" || task.status === "cancelled" || (task.status === "queued" && task.retry_at)) ? taskStatusTone(task.status)
                : taskStatusTone(episode.status);
              return (
                <TableRow key={episode.index}>
                  <TableCell className="max-w-56 whitespace-normal break-words">
                    <span title={episode.source}>
                      {episode.videoUrl && /^https:\/\/youtu\.be\/[A-Za-z0-9_-]+$/.test(episode.videoUrl) ? (
                        <a href={episode.videoUrl} target="_blank" rel="noreferrer" className="underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                          {episode.title}
                        </a>
                      ) : episode.title || `第${episode.index}集`}
                    </span>
                  </TableCell>
                  <TableCell><StatusTag tone={tone}>{status}</StatusTag></TableCell>
                  <TableCell className="tabular-nums">
                    {done ? "100%" : typeof episode.percent === "number" ? `${Number(episode.percent.toFixed(1))}%` : ""}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </section>
  );
}
