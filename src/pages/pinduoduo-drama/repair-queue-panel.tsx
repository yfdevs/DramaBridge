import { StateView } from "@/components/ui/state-view";
import { RepairReplayLink } from "./repair-replay-link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { PlayIcon, StopCircleIcon, SettingsIcon } from "@/components/ui/solar-icons";
import {
  pinduoduoScriptAiService,
  type WorkbuddyBuiltinModel,
} from "@/platforms/pinduoduo-drama/script-ai-service";
import { Button } from "@/components/ui/button";
import {
  pinduoduoRepairService,
  type RepairQueueState,
} from "@/platforms/pinduoduo-drama/repair-service";
import { useEffect, useState } from "react";
import {
  pinduoduoDramaService,
  type PinduoduoDramaAccount,
} from "@/platforms/pinduoduo-drama/service";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  CheckCircleIcon,
  ChevronDownIcon,
  CircleIcon,
  DangerTriangleIcon,
  LoaderIcon,
} from "@/components/ui/solar-icons";
import { Progress } from "@/components/ui/progress";
import type { RepairStage } from "@/platforms/pinduoduo-drama/repair-service";

const stages: { id: RepairStage; label: string }[] = [
  { id: "source", label: "领取与读取原片" },
  { id: "analysis", label: "画面与对白分析" },
  { id: "report", label: "生成修改计划" },
  { id: "edit", label: "执行本地剪辑" },
  { id: "save", label: "保存处理结果" },
];
const labels = {
  running: "进行中",
  completed: "完成",
  warning: "需关注",
  failed: "失败",
  pending: "等待",
  stopped: "已停止",
};

function TaskChecks({
  task,
  running,
}: {
  task: NonNullable<RepairQueueState["task"]>;
  running: boolean;
}) {
  const visible = task.resumeEdit ? stages.slice(3) : stages;
  const rows = visible.map((stage, index) => {
    const entries = task.events.filter((event) => event.stage === stage.id);
    const last = entries[entries.length - 1];
    const advanced = task.events.some(
      (event) => visible.findIndex((item) => item.id === event.stage) > index,
    );
    const warning = entries.find((event) => event.status === "warning");
    const finished = !!last && (advanced || stage.id === "save") && last.status !== "failed";
    const status: keyof typeof labels = !last
      ? "pending"
      : last.status === "failed"
        ? "failed"
        : warning && finished
          ? "warning"
          : advanced || stage.id === "save"
            ? "completed"
            : running
              ? "running"
              : "stopped";
    return {
      ...stage,
      status,
      finished,
      detail: (status === "warning" ? warning?.detail : "") || last?.detail || last?.title,
    };
  });
  const done = rows.filter((row) => row.finished).length;
  return (
    <div className="space-y-3 border-t pt-3">
      <div className="flex items-center gap-3 text-sm">
        <span className="truncate font-medium" title={task.title}>
          {task.title}
        </span>
        <span className="truncate text-xs text-muted-foreground">{task.account}</span>
        <span className="ml-auto shrink-0 text-xs tabular-nums">
          {done} / {rows.length} 阶段
        </span>
      </div>
      <Progress
        aria-label="本集阶段进度"
        value={(done / rows.length) * 100}
        tone={rows.some((row) => row.status === "failed") ? "failed" : !running && done < rows.length ? "paused" : undefined}
      />
      <ol aria-label="本集处理阶段" className="grid gap-3 @2xl:grid-flow-col @2xl:auto-cols-fr">
        {rows.map((row) => {
          const Icon =
            row.status === "completed"
              ? CheckCircleIcon
              : row.status === "running"
                ? LoaderIcon
                : row.status === "failed" || row.status === "warning"
                  ? DangerTriangleIcon
                  : CircleIcon;
          const tone = {
            completed: "text-[#218358] dark:text-[#3dd68c]",
            running: "text-[#0d74ce] dark:text-[#70b8ff]",
            warning: "text-[#ad5700] dark:text-[#ffca16]",
            failed: "text-[#ce2c31] dark:text-[#ff9592]",
            pending: "text-muted-foreground",
            stopped: "text-muted-foreground",
          }[row.status];
          return (
            <li key={row.id} className="min-w-0 text-xs">
              <div className={`flex items-center gap-1.5 font-medium ${tone}`}>
                <Icon
                  aria-hidden
                  className={`size-4 shrink-0 ${row.status === "running" ? "motion-safe:animate-spin" : ""}`}
                />
                {row.label}
                <span className="@2xl:sr-only">{labels[row.status]}</span>
              </div>
              <p title={row.detail} className="mt-1 line-clamp-2 break-all text-muted-foreground">
                {row.detail || <span className="hidden @2xl:inline">{labels[row.status]}</span>}
              </p>
            </li>
          );
        })}
      </ol>
      <details className="border-t pt-2">
        <summary className="cursor-pointer text-xs">
          执行日志与提示词（{task.events.length}）
        </summary>
        <ol className="mt-2 max-h-56 overflow-auto text-xs">
          {task.events.map((event, index) => (
            <li className="border-b py-1.5" key={index}>
              <time className="tabular-nums">{new Date(event.time).toLocaleTimeString()}</time>{" "}
              {event.title}（{labels[event.status]}）
              {event.detail && (
                <p className="whitespace-pre-wrap break-all text-muted-foreground">
                  {event.detail}
                </p>
              )}
            </li>
          ))}
        </ol>
      </details>
      {task.report && (
        <details>
          <summary className="cursor-pointer text-xs">分析报告与工具计划</summary>
          <div className="prose max-h-96 overflow-auto">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              skipHtml
              components={{
                img: () => null,
                a: ({ children, href }) => (
                  <RepairReplayLink href={href} videoKey={task.key}>
                    {children}
                  </RepairReplayLink>
                ),
              }}
            >
              {task.report}
            </ReactMarkdown>
          </div>
        </details>
      )}
    </div>
  );
}
export function RepairQueuePanel({
  selectedIds: externalIds,
  onQueueChange,
}: {
  onQueueChange?: () => void;
  selectedIds?: string[];
}) {
  const [models, setModels] = useState<WorkbuddyBuiltinModel[]>([]);
  const [model, setModel] = useState("");
  const [accounts, setAccounts] = useState<PinduoduoDramaAccount[]>([]);
  const [chosenIds, setChosenIds] = useState<string[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  const [setupError, setSetupError] = useState("");
  const selectedIds = externalIds ?? chosenIds;
  useEffect(() => {
    setReady(false);
    setSetupError("");
    let live = true;
    Promise.all([
      pinduoduoScriptAiService.getConfig(),
      pinduoduoScriptAiService.listWorkbuddyBuiltins(),
      pinduoduoDramaService.listAccounts(),
    ])
      .then(([config, catalog, result]) => {
        if (!live) return;
        setAccounts(result.accounts);
        setChosenIds(
          result.selectedAccountIds.filter((id) =>
            result.accounts.some((account) => account.accountId === id),
          ),
        );
        setReady(true);
        const available = catalog.models;
        setModels(available);
        setModel(available.find((item) => item.id === config.model)?.id || available[0]?.id || "");
      })
      .catch((error) => {
        if (live) setSetupError(String(error));
      });
    return () => {
      live = false;
    };
  }, [attempt]);
  const [queue, setQueue] = useState<RepairQueueState>();
  const lastEvent = queue?.task?.events[queue.task.events.length - 1];
  const refreshKey = [
    queue?.running,
    queue?.completed,
    queue?.failed,
    queue?.task?.key,
    lastEvent && ["待人工复核", "待补传"].includes(lastEvent.title) ? lastEvent.title : "",
  ].join("/");
  useEffect(() => {
    onQueueChange?.();
  }, [onQueueChange, refreshKey]);
  const [once, setOnce] = useState(false);
  const [queueBusy, setQueueBusy] = useState(false);
  const [queueError, setQueueError] = useState("");
  useEffect(() => {
    if (!window.ipcRenderer) return;
    let live = true;
    const refresh = async () => {
      try {
        const state = await pinduoduoRepairService.queueState();
        if (live) setQueue(state);
      } catch (error) {
        if (live) setQueueError(error instanceof Error ? error.message : String(error));
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 3000);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, []);
  async function toggleQueue() {
    setQueueBusy(true);
    setQueueError("");
    try {
      setQueue(
        await (queue?.running
          ? pinduoduoRepairService.stopQueue()
          : pinduoduoRepairService.startQueue(once, selectedIds, model)),
      );
    } catch (error) {
      setQueueError(error instanceof Error ? error.message : String(error));
    } finally {
      setQueueBusy(false);
    }
  }
  const locked = queueBusy || !!queue?.running;
  const ids = queue?.running && queue.accountIds ? queue.accountIds : selectedIds;
  const activeModel = queue?.running ? queue.model || model : model;
  return (
    <section aria-label="按账号改剧" className="@container rounded-xl border bg-card">
      <div className="grid items-end gap-3 p-4 @md:grid-cols-2 @2xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto]">
        <h2 className="col-span-full flex items-center gap-2 text-sm font-semibold">
          <SettingsIcon className="size-4 text-muted-foreground" />
          任务设置
        </h2>
        {!externalIds && (
          <div className="flex min-w-0 flex-col gap-1.5">
            <p className="text-xs text-muted-foreground">采集账号</p>
            <DropdownMenu>
              <DropdownMenuTrigger
                disabled={locked || !ready}
                render={
                  <Button
                    variant="outline"
                    className="w-full justify-between font-normal"
                    aria-label="选择采集账号"
                  />
                }
              >
                <span className="truncate">
                  {ids.length === 1
                    ? accounts.find((a) => a.accountId === ids[0])?.accountName || ids[0]
                    : ids.length
                      ? `已选 ${ids.length} 个账号`
                      : "选择账号"}
                </span>
                <ChevronDownIcon className="size-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-72 min-w-[var(--anchor-width)] overflow-auto"
              >
                {accounts.map((account) => (
                  <DropdownMenuCheckboxItem
                    key={account.accountId}
                    checked={ids.includes(account.accountId)}
                    closeOnClick={false}
                    onCheckedChange={(checked) =>
                      setChosenIds((prev) =>
                        checked
                          ? [...new Set([...prev, account.accountId])]
                          : prev.filter((id) => id !== account.accountId),
                      )
                    }
                  >
                    <span>
                      {account.accountName}{" "}
                      <small className="text-xs text-muted-foreground">{account.accountId}</small>
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
                {!accounts.length && <StateView size="inline" variant="account" title="暂无可用账号" />}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="text-xs text-muted-foreground">分析模型</p>
          <Select
            value={activeModel}
            disabled={locked || !models.length}
            onValueChange={(value) => value && setModel(value)}
          >
            <SelectTrigger className="w-full" aria-label="分析模型">
              <SelectValue>
                {models.find((item) => item.id === activeModel)?.name ||
                  activeModel ||
                  "等待模型目录"}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {models.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <label className="flex h-8 items-center gap-2 text-sm">
          <Checkbox
            checked={queue?.running ? !!queue.once : once}
            disabled={locked}
            onCheckedChange={setOnce}
          />
          仅处理一集
        </label>
        <Button
          className="px-4"
          variant={queue?.running ? "outline" : "default"}
          disabled={!queue || queueBusy || (!queue.running && (!ids.length || !ready || !model))}
          onClick={() => void toggleQueue()}
        >
          {queue?.running ? <StopCircleIcon /> : <PlayIcon />}
          {queue?.running ? "停止改剧" : "获取并改剧"}
        </Button>
        {setupError && (
          <div role="alert" className="col-span-full break-all text-xs text-destructive">
            {setupError}{" "}
            <Button size="sm" variant="ghost" onClick={() => setAttempt((n) => n + 1)}>
              重新加载
            </Button>
          </div>
        )}
      </div>
      <div className="min-w-0 space-y-3 rounded-b-xl border-t bg-muted/30 px-4 py-3">
        <header className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
          <h2 className="flex items-center gap-2 font-medium">
            <span
              className={`size-2 rounded-full ${queue?.running ? "bg-[#0090ff]" : "bg-muted-foreground/50"}`}
            />
            {queue?.running ? "处理中" : queue ? "空闲" : "连接中"}
          </h2>
          {queue?.message && (
            <p role="status" className="min-w-0 flex-1 basis-48 break-all text-muted-foreground">
              {queue.message}
            </p>
          )}
          {queue && (
            <div className="ml-auto flex gap-4 tabular-nums text-muted-foreground">
              <span>
                已分析 <strong className="text-foreground">{queue.completed}</strong>
              </span>
              <span>
                失败{" "}
                <strong className={queue.failed ? "text-destructive" : "text-foreground"}>
                  {queue.failed}
                </strong>
              </span>
            </div>
          )}
        </header>
        {queue?.task && <TaskChecks task={queue.task} running={queue.running} />}
        {queueError && (
          <p role="alert" className="text-sm text-destructive">
            {queueError}
          </p>
        )}
      </div>
    </section>
  );
}
