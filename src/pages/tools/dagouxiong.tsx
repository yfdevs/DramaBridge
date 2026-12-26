import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { format } from "date-fns";
import { FilterSearchField, FilterToolbar } from "@/components/filter-controls";
import { ListFilterMenu } from "@/components/list-filter-menu";
import { WorkspaceActions } from "@/components/workspace-toolbar";
import { StatusTag } from "@/components/ui/status-tag";
import { taskStatusTone } from "@/pages/shared/task-status-tone";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { FailureTooltip } from "@/components/ui/failure-tooltip";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/notifications";
import { OverflowText } from "@/components/ui/overflow-text";
import { Progress } from "@/components/ui/progress";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  FolderOpenIcon, InfoIcon, PauseCircleLinearIcon, PlayIcon, RefreshIcon, SettingsIcon, TrashIcon, type SolarIcon,
} from "@/components/ui/solar-icons";
import { StateView } from "@/components/ui/state-view";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { TaskOverallProgress } from "@/pages/shared/task-overall-progress";
import { YoutubeListPagination } from "@/pages/youtube-drama/list-controls";
import { useYoutubePagination } from "@/pages/youtube-drama/use-youtube-pagination";
import { wechatVideoService as studio, type StudioJob } from "@/platforms/wechat-drama/service";

const steps = ["启动工作台并检查密钥", "切片与擦除字幕", "导入素材并生成分镜和资产", "录制工作台并保存截图"];
const baiduSteps = ["下载百度网盘剧集", ...steps];
const jobSteps = (job: StudioJob) => job.source === "baidu" ? baiduSteps : steps;
const jobStep = (job: StudioJob) => job.stage + (job.source === "baidu" ? 1 : 0);
const labels = { running: "处理中", queued: "排队中", pausing: "暂停中", paused: "已暂停", complete: "已完成", failed: "失败" };
const tones = { running: "active", queued: "paused", pausing: "paused", paused: "paused", complete: "complete", failed: "failed" } as const;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function stageText(job: StudioJob) {
  if (job.status === "queued") return "等待工作台空闲";
  if (job.status === "pausing") return "正在停止当前步骤";
  if (job.status === "paused") return job.elapsedMs === undefined ? "尚未开始" : jobSteps(job)[jobStep(job)];
  if (job.status === "complete") return "已保存录屏和 5 张截图";
  return job.message.replace(/ · /g, "，") || jobSteps(job)[jobStep(job)];
}

function StudioProgress({ job }: { job: StudioJob }) {
  const steps = jobSteps(job);
  const done = jobStep(job);
  const fraction = job.stageFraction ?? 0;
  const groups = steps.map((label, index) => ({
    label, parts: [{ fill: index < done ? 1 : index === done ? fraction : 0 }],
  }));
  return <TaskOverallProgress tone={tones[job.status]}
    progress={{ steps, done, groups, percent: (done + fraction) * 100 / steps.length }} />;
}

function StudioStatus({ job }: { job: StudioJob }) {
  return (
    <FailureTooltip reason={job.status === "failed" ? job.message : undefined}>
      <StatusTag tone={taskStatusTone(job.status)}>{labels[job.status]}</StatusTag>
    </FailureTooltip>
  );
}

function WorkingTime({ job }: { job: StudioJob }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (job.status !== "running" && job.status !== "pausing") return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [job.status]);
  if (!job.startedAt && job.elapsedMs === undefined) return null;
  const current = job.startedAt ? Math.max(0, (job.finishedAt ?? now) - job.startedAt) : 0;
  const seconds = Math.floor(((job.elapsedMs ?? 0) + current) / 1000);
  if (seconds >= 3600) return Math.floor(seconds / 3600) + "小时" + Math.floor(seconds / 60) % 60 + "分";
  if (seconds >= 60) return Math.floor(seconds / 60) + "分" + seconds % 60 + "秒";
  return seconds + "秒";
}

function JobAction({ label, icon: Icon, onClick }: {
  label: string; icon: SolarIcon; onClick: () => void | Promise<void>;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button size="icon-sm" variant="ghost" aria-label={label}
        onClick={() => void Promise.resolve(onClick()).catch(error => toast.error(errorText(error)))} />}>
        <Icon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function StudioDetails({ job, close }: { job?: StudioJob; close: () => void }) {
  return (
    <Sheet open={!!job} onOpenChange={open => { if (!open) close(); }}>
      <SheetContent showCloseButton className="youtube-theme gap-0 shadow-none data-[side=right]:w-full data-[side=right]:sm:max-w-xl duration-250 ease-out">
        <SheetHeader className="border-b p-5 pr-12">
          <SheetTitle className="break-all text-base">{job?.title}</SheetTitle>
          <SheetDescription className="break-all text-xs">{job?.root}</SheetDescription>
        </SheetHeader>
        {job && (
          <div className="space-y-5 overflow-auto p-5 text-xs leading-5">
            <div className="flex items-center justify-between gap-4">
              <StudioStatus job={job} />
              <div className="w-52"><StudioProgress job={job} /></div>
            </div>
            <ol className="space-y-3">
              {jobSteps(job).map((step, index) => {
                const current = index === jobStep(job) && job.status !== "queued";
                return (
                  <li key={step}>
                    <div className="flex justify-between gap-3">
                      <span className={current ? "font-medium" : "text-muted-foreground"}>{step}</span>
                      <span className={current && job.status === "failed" ? "text-destructive" : "text-muted-foreground"}>
                        {index < jobStep(job) ? "已完成" : current ? labels[job.status] : job.status === "failed" ? "未执行" : "待处理"}
                      </span>
                    </div>
                    {current && <>
                      <Progress className="my-2" tone={tones[job.status]} aria-label="当前阶段进度"
                        value={job.stageFraction === undefined ? null : job.stageFraction * 100} />
                      <p className={"whitespace-pre-wrap break-all " + (job.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
                        {stageText(job)}
                      </p>
                    </>}
                  </li>
                );
              })}
            </ol>
            {job.status === "paused" && <p className="text-muted-foreground">
              继续后会排到队尾，未完成的步骤可能需要重新执行。
            </p>}
            <p className="border-t pt-4 text-muted-foreground">
              每段 61 秒，前 4 段擦除字幕后导入工作台，剩余片段在后台切割。每部剧生成 1 个 MP4 录屏和 5 张截图。
            </p>
            {job.output && <div className="space-y-3">
              <p className="break-all">{job.output}</p>
              <Button variant="outline" size="sm" onClick={() => void studio.revealStudioVideo(job.id).catch(e => toast.error(errorText(e)))}>
                <FolderOpenIcon /> 打开输出目录
              </Button>
            </div>}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

function AddBaiduJob({ onAdded }: { onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  const [shareText, setShareText] = useState("");
  const [title, setTitle] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");

  async function add() {
    setAdding(true);
    setError("");
    try {
      const { added } = await studio.addStudioBaiduJob(shareText, title.trim());
      if (!added) {
        setError("这个剧目已在队列中");
        return;
      }
      setShareText("");
      setTitle("");
      setOpen(false);
      onAdded();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setAdding(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!adding) setOpen(next); }}>
      <DialogTrigger render={<Button size="sm" variant="outline" />}>添加百度链接</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>添加百度网盘任务</DialogTitle>
          <DialogDescription>粘贴带提取码的分享内容。下载完成后自动运行大狗熊。</DialogDescription>
        </DialogHeader>
        <form className="grid gap-3" onSubmit={event => { event.preventDefault(); if (!adding) void add(); }}>
          <label className="grid gap-1.5">
            百度网盘分享
            <Textarea required rows={3} value={shareText} onChange={event => setShareText(event.target.value)}
              placeholder="粘贴百度网盘链接和提取码" disabled={adding} />
          </label>
          <label className="grid gap-1.5">
            剧名（必填）
            <Input required value={title} onChange={event => setTitle(event.target.value)} disabled={adding} />
          </label>
          {error && <p role="alert" className="break-all text-xs text-destructive">{error}</p>}
          <Button type="submit" disabled={adding || !shareText.trim() || !title.trim()} aria-busy={adding}>
            {adding ? "添加中…" : "加入队列"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DagouxiongPage() {
  const [jobs, setJobs] = useState<StudioJob[]>([]);
  const [selecting, setSelecting] = useState(false);
  const [error, setError] = useState("");
  const [keyword, setKeyword] = useState("");
  const [status, setStatus] = useState<string[]>([]);
  const [selected, setSelected] = useState<string>();
  const [deleting, setDeleting] = useState<StudioJob>();
  const navigate = useNavigate();

  useEffect(() => {
    let ignoreSnapshot = false;
    const unsubscribe = studio.onStudioJobs(next => {
      ignoreSnapshot = true;
      setJobs(next);
    });
    void studio.getStudioJobs().then(
      initial => { if (!ignoreSnapshot) setJobs(initial); },
      reason => { if (!ignoreSnapshot) setError(errorText(reason)); },
    );
    return () => {
      ignoreSnapshot = true;
      unsubscribe();
    };
  }, []);

  const active = jobs.filter(job => job.status !== "complete" && job.status !== "failed");
  const history = jobs.filter(job => job.status === "complete" || job.status === "failed").reverse();
  const query = keyword.trim().toLowerCase();
  const list = useYoutubePagination([...active, ...history].filter(job =>
    (!status.length || status.includes(job.status)) && job.root.toLowerCase().includes(query)));
  const reset = () => { setStatus([]); setKeyword(""); list.reset(); };

  async function addJobs() {
    setSelecting(true);
    setError("");
    try {
      const { added, skipped } = await studio.addStudioJobs();
      if (added) reset();
      if (skipped) toast.warning("已跳过 " + skipped + " 个已在队列中的目录");
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSelecting(false);
    }
  }

  return (
    <main aria-label="大狗熊任务列表" className="youtube-theme youtube-list-page flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <WorkspaceActions label="大狗熊操作">
        <Button size="sm" variant="ghost" onClick={() => navigate("/app/config", { state: { returnRoute: "tools/dagouxiong" } })}>
          <SettingsIcon /> 工作台设置
        </Button>
        <AddBaiduJob onAdded={reset} />
        <Button size="sm" onClick={() => void addJobs()} disabled={selecting} aria-busy={selecting}>
          {selecting ? "选择目录中…" : "添加本地目录"}
        </Button>
      </WorkspaceActions>
      <div className="youtube-list-content @container flex min-h-0 w-full flex-1 flex-col font-workspace text-sm [&_[data-slot=button]]:text-xs">
        {error && <p role="alert" className="break-all text-xs leading-5 text-destructive">{error}</p>}
        <section className="youtube-list flex min-h-0 min-w-0 flex-1 flex-col">
          <FilterToolbar label="任务筛选" className="shrink-0 border-b pl-2.5 pr-4 py-1.5">
            <ListFilterMenu label="筛选任务" groups={[{
              key: "status", label: "任务状态", values: status, defaultValue: "",
              onValuesChange: value => { setStatus(value); list.reset(); },
              options: [{ value: "", label: "全部", count: jobs.length },
                ...Object.entries(labels).map(([value, label]) => ({
                  value, label, count: jobs.filter(job => job.status === value).length,
                }))],
            }]} />
            <FilterSearchField label="搜索任务" placeholder="搜索剧名或目录" value={keyword}
              onChange={value => { setKeyword(value); list.reset(); }} />
            {history.length > 0 && <Button variant="ghost" size="sm" title="清除已完成和失败记录，保留本地文件"
              onClick={() => void studio.clearStudioHistory().catch(e => toast.error(errorText(e)))}>
              清空处理记录
            </Button>}
            <YoutubeListPagination list={list} />
          </FilterToolbar>
          <Table stickyActions key={list.page} containerRef={list.containerRef} className="min-w-[880px] table-fixed" aria-label="录屏任务">
            <TableHeader>
              <TableRow>
                <TableHead className="w-40">剧名</TableHead>
                <TableHead className="w-22">状态</TableHead>
                <TableHead>当前阶段</TableHead>
                <TableHead className="w-40">总进度</TableHead>
                <TableHead className="w-28">创建时间</TableHead>
                <TableHead className="w-24" title="不含排队和暂停时间">工作耗时</TableHead>
                <TableHead className="w-32">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.items.map(job => {
                const details = () => setSelected(job.id);
                return (
                  <TableRow key={job.id} data-state={job.id === selected ? "selected" : undefined}>
                    <TableCell className="max-w-0">
                      <OverflowText as="button" onClick={details} title={job.root}
                        className="w-full truncate text-left font-medium underline-offset-4 hover:underline focus-visible:underline">
                        {job.title}
                      </OverflowText>
                    </TableCell>
                    <TableCell><StudioStatus job={job} /></TableCell>
                    <TableCell className="min-w-0">
                      <OverflowText className={job.status === "failed" ? "text-destructive" : "text-muted-foreground"}>
                        {stageText(job)}
                      </OverflowText>
                    </TableCell>
                    <TableCell><StudioProgress job={job} /></TableCell>
                    <TableCell className="tabular-nums text-muted-foreground">
                      <time dateTime={new Date(job.createdAt).toISOString()} title={format(job.createdAt, "yyyy-MM-dd HH:mm:ss")}>
                        {format(job.createdAt, "MM/dd HH:mm")}
                      </time>
                    </TableCell>
                    <TableCell className="tabular-nums text-muted-foreground"><WorkingTime job={job} /></TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1">
                        <JobAction label="任务详情" icon={InfoIcon} onClick={details} />
                        {(job.status === "queued" || job.status === "running") &&
                          <JobAction label="暂停任务" icon={PauseCircleLinearIcon} onClick={() => studio.pauseStudioJob(job.id)} />}
                        {job.status === "paused" && <JobAction label="继续任务" icon={PlayIcon} onClick={() => studio.resumeStudioJob(job.id)} />}
                        {job.status === "failed" && <JobAction label="重试任务" icon={RefreshIcon} onClick={() => studio.retryStudioJob(job.id)} />}
                        {job.status === "complete" && <JobAction label="打开输出目录" icon={FolderOpenIcon} onClick={() => studio.revealStudioVideo(job.id)} />}
                        <JobAction label="删除任务" icon={TrashIcon} onClick={() => setDeleting(job)} />
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
              {!list.total && (
                <TableRow>
                  <TableCell colSpan={7} className="p-3">
                    {query || status.length ? (
                      <StateView variant="search" title="没有符合条件的任务"
                        action={<Button size="sm" variant="outline" onClick={reset}>清除筛选</Button>} />
                    ) : (
                      <StateView variant="video" title="还没有任务"
                        description="可添加本地剧目目录或百度网盘分享链接，任务按添加顺序处理。"
                        action={<Button size="sm" disabled={selecting} onClick={() => void addJobs()}>
                          <FolderOpenIcon /> 选择剧目并开始
                        </Button>} />
                    )}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </section>
        <p className="pb-3 text-xs leading-5 text-muted-foreground">
          开始前请退出大狗熊。首次运行需联网，生成资产会消耗模型额度。缺少密钥时会尝试保存全局火山方舟密钥。
        </p>
      </div>
      <StudioDetails job={jobs.find(job => job.id === selected)} close={() => setSelected(undefined)} />
      <AlertDialog open={!!deleting} onOpenChange={open => { if (!open) setDeleting(undefined); }}>
        <AlertDialogContent className="youtube-theme">
          <AlertDialogHeader>
            <AlertDialogTitle>删除任务？</AlertDialogTitle>
            <AlertDialogDescription className="break-all">
              “{deleting?.title}”将从列表移除。如果任务正在处理，会同时停止。本地素材和已生成的文件会保留。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => {
              if (deleting) void studio.removeStudioJob(deleting.id).catch(e => toast.error(errorText(e)));
              setDeleting(undefined);
            }}>确认删除</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
