import { RepairReplayLink } from "./repair-replay-link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Message, MessageHeader, MessageContent } from "@/components/ui/message";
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
    <Message>
      <MessageContent className="gap-3">
        <MessageHeader className="justify-between gap-3 px-0">
          <span>
            {task.account} · {task.title}
          </span>
          <span className="shrink-0 tabular-nums">
            {done} / {rows.length} 阶段
          </span>
        </MessageHeader>
        <Progress aria-label="本集阶段进度" value={(done / rows.length) * 100} />
        <ol aria-label="本集处理阶段" className="divide-y">
          {rows.map((row) => {
            const Icon =
              row.status === "completed"
                ? CheckCircleIcon
                : row.status === "running"
                  ? LoaderIcon
                  : row.status === "failed" || row.status === "warning"
                    ? DangerTriangleIcon
                    : CircleIcon;
            return (
              <li
                key={row.id}
                className="grid grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-2.5 py-2"
              >
                <Icon
                  aria-hidden
                  className={`mt-0.5 size-4 ${row.status === "running" ? "motion-safe:animate-spin" : ""} ${row.status === "pending" ? "text-muted-foreground" : ""}`}
                />
                <div className="min-w-0">
                  <p className="text-sm">{row.label}</p>
                  {row.detail && (
                    <p className="line-clamp-2 break-all text-xs text-muted-foreground">{row.detail}</p>
                  )}
                </div>
                <span
                  className={`rounded px-1.5 py-0.5 text-xs ${
                    row.status === "failed"
                      ? "bg-destructive/10 text-destructive"
                      : row.status === "running"
                        ? "bg-primary/10 text-primary"
                        : "bg-muted text-muted-foreground"
                  }`}
                >
                  {labels[row.status]}
                </span>
              </li>
            );
          })}
        </ol>
        <details className="border-t pt-2">
          <summary className="cursor-pointer text-xs">
            阶段、提示词与工具日志 · {task.events.length}
          </summary>
          <ol className="mt-2 max-h-56 overflow-auto text-xs">
            {task.events.map((event, index) => (
              <li className="border-b py-1.5" key={index}>
                <time className="tabular-nums">{new Date(event.time).toLocaleTimeString()}</time> ·{" "}
                {event.title} · {labels[event.status]}
                {event.detail && <p className="whitespace-pre-wrap break-all text-muted-foreground">{event.detail}</p>}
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
                components={{ img: () => null, a: ({ children, href }) => <RepairReplayLink href={href} videoKey={task.key}>{children}</RepairReplayLink> }}
              >
                {task.report}
              </ReactMarkdown>
            </div>
          </details>
        )}
      </MessageContent>
    </Message>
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
    <section
      aria-label="按账号改剧"
      className="grid gap-3 lg:grid-cols-[minmax(15rem,0.85fr)_minmax(0,1.6fr)]"
    >
      <div className="flex flex-col gap-4 rounded-lg border bg-card p-4">
        <h2 className="text-sm font-semibold">任务设置</h2>
        {!externalIds && (
          <div className="space-y-1.5">
            <p className="text-xs text-muted-foreground">采集账号</p>
            <DropdownMenu>
              <DropdownMenuTrigger
                disabled={locked || !ready}
                render={
                  <Button
                    variant="outline"
                    className="w-full justify-between"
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
              <DropdownMenuContent align="start" className="max-h-72 overflow-auto">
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
                      <small className="text-muted-foreground">{account.accountId}</small>
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
                {!accounts.length && <p className="p-2 text-xs">暂无可用账号</p>}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
        <div className="space-y-1.5">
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
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={queue?.running ? queue.once : once}
            disabled={locked}
            onCheckedChange={setOnce}
          />
          仅处理一集
        </label>
        <Button
          className="mt-auto"
          size="sm"
          variant={queue?.running ? "outline" : "default"}
          disabled={!queue || queueBusy || (!queue.running && (!ids.length || !ready || !model))}
          onClick={() => void toggleQueue()}
        >
          {queue?.running ? "停止改剧" : "获取并改剧"}
        </Button>
        {setupError && (
          <div role="alert" className="text-xs text-destructive">
            {setupError}{" "}
            <Button size="sm" variant="ghost" onClick={() => setAttempt((n) => n + 1)}>
              重新加载
            </Button>
          </div>
        )}
      </div>
      <div className="min-w-0 space-y-3 rounded-lg border bg-card p-4">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">处理进度</h2>
          {queue && (
            <span className="text-xs text-muted-foreground">
              已分析 {queue.completed} · 失败 {queue.failed}
            </span>
          )}
        </header>
        <p role="status" className="text-sm text-muted-foreground">
          {queue?.message || "选择账号后开始获取问题视频。"}
        </p>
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
