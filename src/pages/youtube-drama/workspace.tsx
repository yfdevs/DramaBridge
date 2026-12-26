import { YoutubeOverallProgress } from "./overall-progress";
import { StateView } from "@/components/ui/state-view";
import { ManagementListSkeleton, ManagementTableSkeleton } from "@/pages/shared/management-skeleton";
import { OverflowText } from "@/components/ui/overflow-text";
import { YoutubeTaskProgress as TaskProgress, youtubeDuration } from "./task-progress";
import { ListFilterMenu } from "@/components/list-filter-menu";
import { Fragment, useMemo, useState } from "react";
import { YoutubeAddTaskButton } from "./add-task-button";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogTrigger, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from "@/components/ui/alert-dialog";
import { FilterSearchField, FilterToolbar } from "@/components/filter-controls";
import {
  Table,
  TableHeader,
  TableHead,
  TableBody,
  TableRow,
  TableCell,
} from "@/components/ui/table";
import { UndoIcon, PauseCircleLinearIcon as PauseIcon, PlayIcon, RefreshIcon as RefreshCwIcon, InfoIcon, TrashIcon, StopCircleIcon } from "@/components/ui/solar-icons";
import {Tooltip,TooltipTrigger,TooltipContent} from "@/components/ui/tooltip";
import { youtubeService, isYoutubeWeb, type YoutubeTask } from "@/platforms/youtube-drama/service";
import { useYoutubeRuntime, type YoutubeModel } from "./use-youtube-runtime";
import {
  YoutubeServiceActions,
  YoutubeEnvironmentWarning,
  YoutubePageContent,
} from "./shared";
import { YoutubeListPagination } from "./list-controls";
import { useYoutubePagination } from "./use-youtube-pagination";
import { taskAccount, taskMode, uploadPlan } from "./task-options";
import { YoutubeTaskDetails } from "./task-details";
import {
  YoutubeTaskStatus,
  youtubeActiveStatuses as activeStatuses,
  youtubeModeLabels as modes,
} from "./task-status";
import { youtubeTaskElapsed } from "./task-progress-data";
import { YoutubeWebTaskProgress, youtubeWebCreatedTime } from "./web-task-progress";
import { YoutubeWebTaskFailure } from "./web-task-failure";
import { youtubeTaskFailure } from "./task-failure";

type TaskAction = "resume" | "retry" | "pause" | "cancel";
function taskActions(task: YoutubeTask): TaskAction[] {
  if (task.status === "paused") return ["resume"];
  if (["failed", "cancelled"].includes(task.status)) return ["retry"];
  if (task.status === "queued") return ["pause", "cancel"];
  if (activeStatuses.includes(task.status)) return ["pause"];
  return [];
}

function TaskActions({
  task,
  disabled,
  onDetails,
  run,
  showDetails = true,
}: {
  task: YoutubeTask;
  disabled: boolean;
  onDetails: () => void;
  run: YoutubeModel["run"];
  showDetails?: boolean;
}) {
  const [pending,setPending]=useState<TaskAction|null>(null);
  return (
    <div className="flex flex-nowrap items-center justify-start gap-1 whitespace-nowrap [&>button]:shrink-0">
      {showDetails && (
        <Tooltip><TooltipTrigger render={<Button size="icon-sm" variant="ghost" aria-label="任务详情" onClick={onDetails} />}><InfoIcon className="size-4" aria-hidden="true" /></TooltipTrigger><TooltipContent>任务详情</TooltipContent></Tooltip>
      )}
      {taskActions(task).map((action) => {
        const label={resume:"继续",retry:"重试",pause:"暂停",cancel:"取消"}[action];
        const Icon={resume:PlayIcon,retry:RefreshCwIcon,pause:PauseIcon,cancel:StopCircleIcon}[action];
        return <Tooltip key={action}><TooltipTrigger render={<Button
          size="icon-sm"
          variant="ghost"
          aria-label={`${label}任务`}
          disabled={disabled||pending!==null}
          aria-busy={pending===action}
          onClick={() => {
            if(pending)return;setPending(action);
            void run(async()=>{
              const result=await youtubeService.request<YoutubeTask>(`/api/tasks/${encodeURIComponent(task.id)}/${action}`, {});
              if(action==="pause"&&result.status!=="paused")throw new Error(`暂停未生效，任务当前状态：${result.status}。请重试暂停。`);
            }).finally(()=>setPending(null));
          }}
        />}>{pending===action?<RefreshCwIcon className="size-4 motion-safe:animate-spin" aria-hidden="true" />:<Icon className="size-4" aria-hidden="true" />}</TooltipTrigger>
          <TooltipContent>{pending===action?`正在${label}…`:action==="pause"?"暂停此任务，保留已完成的文件":`${label}任务`}</TooltipContent></Tooltip>;
      })}
      <AlertDialog>
        <Tooltip><TooltipTrigger render={<AlertDialogTrigger render={<Button size="icon-sm" variant="ghost" aria-label="删除任务" className="text-destructive hover:text-destructive" disabled={disabled} />} />}>
          <TrashIcon className="size-4" aria-hidden="true" />
        </TooltipTrigger><TooltipContent>删除任务</TooltipContent></Tooltip>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除任务？</AlertDialogTitle>
            <AlertDialogDescription>
              将停止“{task.payload.resourceName}”并删除任务及其本地下载资源、处理缓存。其他任务引用的资源会保留，不会删除已上传的 YouTube 视频
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void run(() => youtubeService.request(`/api/tasks/${encodeURIComponent(task.id)}/delete`, {}))}>
              删除任务和资源
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function TaskEmptyState({
  filtered,
  running,
  reset,
  retry,
  locked,
}: {
  filtered: boolean;
  running: boolean;
  reset: () => void;
  retry?: () => void;
  locked: boolean;
}) {
  if (retry) return (
    <StateView variant="error" title="任务列表加载失败" description="请检查服务连接后重试"
      action={<Button size="sm" variant="outline" onClick={retry} disabled={locked}><RefreshCwIcon data-icon="inline-start" />重试</Button>} />
  );
  return (
    <StateView
      variant={filtered ? "search" : running ? "video" : "offline"}
      title={filtered ? "没有符合条件的任务" : running ? "还没有任务" : "YouTube 服务未启动"}
      description={filtered
        ? "调整搜索词或筛选条件后重试"
        : running
          ? "添加任务后，可在这里跟踪处理与上传进度"
          : isYoutubeWeb
            ? "请在桌面端启动服务后添加任务"
            : "启动服务后即可添加任务"}
      action={filtered ? (
        <Button size="sm" variant="outline" onClick={reset}><UndoIcon data-icon="inline-start" />清除筛选</Button>
      ) : running ? <YoutubeAddTaskButton /> : null}
    />
  );
}
export function YoutubeWorkspacePage() {
  const model = useYoutubeRuntime();
  const { status, tasks, accounts, paused, locked, run, loading } = model;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  const [taskStatus, setTaskStatus] = useState<string[]>([]);
  const [mode, setMode] = useState<string[]>([]);
  const [sort, setSort] = useState("newest");
  const accountNames = useMemo(() => new Map(accounts.map((account) => [account.id, account.name])), [accounts]);
  const filtered = useMemo(() => {
    const query = keyword.trim().toLocaleLowerCase();
    return tasks
      .filter(
        (task) =>
          (!query ||
            [task.payload.resourceName, task.payload.title, task.id, task.payload.channelId,
              taskAccount(task.payload, accountNames), uploadPlan(task.payload), ...(task.result?.videoUrls ?? [])].some((value) =>
              value?.toLocaleLowerCase().includes(query),
            )) &&
          (!taskStatus.length || taskStatus.some(status => status === "active"
            ? activeStatuses.includes(task.status)
            : task.status === status)) &&
          (!mode.length || mode.includes(task.payload.mode ?? "merge")),
      )
      .sort((a, b) => {
        const field = sort === "updated" ? "updated" : "created";
        const difference = (Date.parse(b[field]) || 0) - (Date.parse(a[field]) || 0);
        return (sort === "oldest" ? -difference : difference) || a.id.localeCompare(b.id);
      });
  }, [tasks, keyword, taskStatus, mode, sort, accountNames]);
  const list = useYoutubePagination(filtered);
  const hasFilters = Boolean(keyword || taskStatus.length || mode.length);
  const reset = () => {
    setKeyword("");
    setTaskStatus([]);
    setMode([]);
    list.reset();
  };
  const emptyState = (
    <TaskEmptyState filtered={hasFilters} running={status.running} reset={reset} locked={locked}
      retry={model.listErrors.tasks && !tasks.length ? () => void run(model.refresh, { refresh: false }) : undefined} />
  );
  const selected = tasks.find((task) => task.id === selectedId) ?? null;
  const queueActions = (
    <>
      <Button
        size="icon-sm"
        variant="outline"
        aria-label="刷新任务"
        title="刷新任务"
        disabled={locked || loading}
        onClick={() => void run(model.refresh)}
      >
        <RefreshCwIcon aria-hidden="true" />
      </Button>
      <Button
        size="icon-sm"
        variant="state"
        data-active={paused ? "" : undefined}
        aria-label={paused ? "恢复队列" : "暂停队列"}
        title={paused ? "恢复队列" : "暂停队列"}
        disabled={locked || !status.running}
        onClick={() =>
          void run(() => youtubeService.request("/api/settings", { paused: !paused }))
        }
      >
        {paused ? <PlayIcon aria-hidden="true" /> : <PauseIcon aria-hidden="true" />}
      </Button>
    </>
  );
  return (
    <main
      aria-label="YouTube 任务列表"
      className="youtube-theme youtube-list-page flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      <YoutubeServiceActions model={model} title="YouTube 工作台">
        {!isYoutubeWeb && queueActions}
        {!isYoutubeWeb && <YoutubeAddTaskButton />}
      </YoutubeServiceActions>
      <YoutubePageContent>
        {!status.running&&!loading&&tasks.length>0&&<p role="status" className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">服务未启动，任务未执行。进度为上次记录，{isYoutubeWeb?"请在桌面端启动服务。":"请点击右上角“启动服务”继续。"}</p>}
        <YoutubeEnvironmentWarning model={model} />
        {paused && status.running && (
          <p
            role="status"
            className="rounded-md bg-[var(--youtube-warning-bg)] px-4 py-3 text-sm text-[var(--youtube-warning-text)]"
          >
            队列已暂停，新任务将等待恢复后执行
          </p>
        )}
        <section aria-label="YouTube 任务列表" className="youtube-list flex min-h-0 min-w-0 flex-1 flex-col">
          <FilterToolbar label="任务筛选" className="shrink-0 border-b pl-2.5 pr-4 py-1.5">
            <ListFilterMenu
              label="筛选任务"
              groups={[
                {
                  key: "taskStatus",
                  label: "任务状态",
                  values: taskStatus,
                  defaultValue: "",
                  onValuesChange: (value) => {
                    setTaskStatus(value);
                    list.reset();
                  },
                  options: [
                    { value: "", label: "全部" },
                    { value: "active", label: "进行中" },
                    { value: "queued", label: "排队" },
                    { value: "paused", label: "暂停" },
                    { value: "completed", label: "完成" },
                    { value: "failed", label: "失败" },
                    { value: "cancelled", label: "取消" },
                  ].map((option) => isYoutubeWeb ? {
                    ...option,
                    count: tasks.filter((task) => !option.value || (
                      option.value === "active" ? activeStatuses.includes(task.status) : task.status === option.value
                    )).length,
                  } : option),
                },
                {
                  key: "mode",
                  label: "处理方式",
                  values: mode,
                  defaultValue: "all",
                  onValuesChange: (value) => {
                    setMode(value);
                    list.reset();
                  },
                  options: [
                    { value: "all", label: "全部" },
                    ...Object.entries(modes)
                      .filter(([value]) => isYoutubeWeb || value !== "episodes")
                      .map(([value, label]) => ({ value, label: label.replace(/版$/, "") })),
                  ],
                },
                {
                  key: "sort",
                  label: "任务排序",
                  value: sort,
                  defaultValue: "newest",
                  onChange: (value) => {
                    setSort(value);
                    list.reset();
                  },
                  options: [
                    { value: "newest", label: "最新" },
                    { value: "oldest", label: "最早" },
                    { value: "updated", label: "最近更新" },
                  ],
                },
              ]}
            />
            <FilterSearchField
              label="搜索任务"
              placeholder="搜索剧名、账号、上传设置或编号"
              value={keyword}
              onChange={(value) => {
                setKeyword(value);
                list.reset();
              }}
            />
            {isYoutubeWeb && <div className="ml-auto flex items-center gap-2">{queueActions}</div>}
            <YoutubeListPagination list={list} />
          </FilterToolbar>
          {isYoutubeWeb && (
            <div className="flex flex-1 flex-col px-4 lg:hidden" aria-busy={loading} data-skeleton-transition>
              {loading ? (
                <ManagementListSkeleton label="正在读取任务" />
              ) : list.items.length ? (
                list.items.map((task) => (
                  <article
                    key={task.id}
                    aria-label={task.payload.resourceName}
                    className="flex min-w-0 flex-col gap-2 py-3"
                  >
                    <div className="flex min-w-0 items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <OverflowText as="button"
                          className="block max-w-full truncate text-left text-sm font-medium underline-offset-4 hover:underline focus-visible:underline"
                          onClick={() => setSelectedId(task.id)}
                        >
                          {task.payload.resourceName}
                        </OverflowText>
                        {!task.payload.noUpload && <OverflowText as="p" className="mt-1 truncate text-xs text-muted-foreground">
                          {taskAccount(task.payload, accountNames)}
                        </OverflowText>}
                        <p className="mt-1 text-xs font-medium">{uploadPlan(task.payload)}</p>
                        <p className="mt-1 truncate text-xs tabular-nums text-muted-foreground">{taskMode(task.payload)}，{youtubeWebCreatedTime(task.created)}</p>
                      </div>
                      <TaskActions
                        task={task}
                        disabled={locked || !status.running}
                        run={run}
                        onDetails={() => setSelectedId(task.id)}
                      />
                    </div>
                    <div className="flex min-w-0 items-start gap-3">
                      <YoutubeTaskStatus status={task.status} running={status.running} reason={youtubeTaskFailure(task)?.reason} />
                      <div className="min-w-0 flex-1">
                        <YoutubeWebTaskProgress task={task} running={status.running} />
                      </div>
                    </div>
                    <YoutubeWebTaskFailure task={task} />
                  </article>
                ))
              ) : (
                emptyState
              )}
            </div>
          )}
          <Table stickyActions
            key={list.page}
            containerRef={list.containerRef}
            containerClassName={isYoutubeWeb ? "hidden lg:block" : undefined}
            className={isYoutubeWeb ? "min-w-[1180px] table-fixed" : "min-w-[1080px] table-fixed"}
            aria-busy={loading}
          >
            <TableHeader>
              <TableRow>
                <TableHead className="w-40">剧名</TableHead>
                <TableHead className="w-32">上传设置</TableHead>
                <TableHead className="w-22">状态</TableHead>
                <TableHead className="w-24">处理方式</TableHead>
                <TableHead>当前阶段</TableHead>
                {isYoutubeWeb && <TableHead className="w-28">阶段进度</TableHead>}
                <TableHead className="w-36">总进度</TableHead>
                <TableHead className="w-28">创建时间</TableHead>
                <TableHead className="w-24" title="累计实际工作时间，扣除排队、等待资源和暂停时间">工作耗时</TableHead>
                <TableHead className={isYoutubeWeb ? "w-28" : "w-40"}>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody data-skeleton-transition>
              {loading
                ? <ManagementTableSkeleton
                    columns={["w-3/4 max-w-40", "w-20", "h-4 w-12 rounded-full", "w-16", "w-20", ...(isYoutubeWeb ? ["w-16"] : []), "h-2 w-4/5", "w-20", "w-10", "h-5 w-16"]}
                  />
                : list.items.map((task) => {
                    const elapsed = youtubeTaskElapsed(task, status.running);
                    return (
                      <Fragment key={task.id}>
                      <TableRow data-state={task.id === selectedId ? "selected" : undefined}>
                        <TableCell className="max-w-0">
                          <OverflowText as="button"
                            className="block w-full max-w-full truncate text-left font-medium underline-offset-4 hover:underline focus-visible:underline"
                            title={[task.payload.resourceName, task.payload.title&&task.payload.title!==task.payload.resourceName?task.payload.title:undefined]
                              .filter(Boolean)
                              .join("\n")}
                            onClick={() => setSelectedId(task.id)}
                          >
                            {task.payload.resourceName}
                          </OverflowText>
                        </TableCell>
                        <TableCell
                          className="max-w-36 truncate"
                        >
                          <div className="text-xs font-medium">{uploadPlan(task.payload)}</div>
                          {!task.payload.noUpload && (
                            <OverflowText className="mt-1 block truncate text-xs text-muted-foreground">
                              {taskAccount(task.payload, accountNames)}
                            </OverflowText>
                          )}
                        </TableCell>
                        <TableCell>
                          <YoutubeTaskStatus status={task.status} running={status.running} reason={youtubeTaskFailure(task)?.reason} />
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {taskMode(task.payload)}
                          {!!(task.result?.episodeCount || task.payload.episodeCount) && (
                            <div className="mt-1 text-xs tabular-nums">{task.result?.episodeCount || task.payload.episodeCount} 集</div>
                          )}</TableCell>
                        {isYoutubeWeb ? (
                          <YoutubeWebTaskProgress task={task} running={status.running} table />
                        ) : (
                          <TableCell className="min-w-0">
                            {task.status === "completed" && task.payload.noUpload != null ? (
                              <span className="text-xs text-muted-foreground">
                                {task.payload.noUpload ? "已处理，未上传" : task.result?.videoUrls?.length
                                  ? `已记录 ${new Set(task.result.videoUrls).size} 条链接` : "未记录视频链接"}
                              </span>
                            ) : <TaskProgress task={task} running={status.running} compact />}
                          </TableCell>
                        )}
                        <TableCell><YoutubeOverallProgress task={task} running={status.running} /></TableCell>
                        <TableCell className="tabular-nums text-muted-foreground"><time dateTime={task.created} title={new Date(task.created).toLocaleString("zh-CN", { hour12: false })}>{youtubeWebCreatedTime(task.created)}</time></TableCell>
                        <TableCell className="tabular-nums text-muted-foreground">
                          {elapsed !== undefined && Number.isFinite(elapsed)
                            ? youtubeDuration(elapsed)
                            : ""}
                        </TableCell>
                        <TableCell>
                          <TaskActions
                            task={task}
                            disabled={locked || !status.running}
                            onDetails={() => setSelectedId(task.id)}
                            run={run}
                            showDetails={!isYoutubeWeb}
                          />
                        </TableCell>
                      </TableRow>
                      {isYoutubeWeb && task.status === "failed" && (
                        <TableRow>
                          <TableCell colSpan={isYoutubeWeb ? 10 : 9} className="whitespace-normal px-3 !pt-0">
                            <YoutubeWebTaskFailure task={task} />
                          </TableCell>
                        </TableRow>
                      )}
                      </Fragment>
                    );
                  })}
              {!loading && !list.total && (
                <TableRow>
                  <TableCell colSpan={isYoutubeWeb ? 10 : 9} className="p-3">
                    {emptyState}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </section>
      </YoutubePageContent>
      <YoutubeTaskDetails
        task={selected}
        running={status.running}
        onClose={() => setSelectedId(null)}
      />
    </main>
  );
}
