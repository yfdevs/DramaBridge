import { StatusTag } from "@/components/ui/status-tag";
import { taskStatusTone } from "@/pages/shared/task-status-tone";
import { StateView } from "@/components/ui/state-view";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { useNotification } from "@/hooks/use-notification";
import { OverflowText } from "@/components/ui/overflow-text";
import { DocumentAddIcon, FolderOpenIcon, InfoIcon } from "@/components/ui/solar-icons";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { FolderIcon as Folder } from "@/components/ui/solar-icons";
import {
  InputGroup,
  InputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/ui/input-group";
import { WorkspaceActions, WorkspaceNavigation, WorkspacePageActivity, useWorkspacePageActive } from "@/components/workspace-toolbar";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { VideoCompressionPage } from "./video-compression";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { videoSeparation as service } from "@/platforms/video-separation/service";
type Task = { id: string; directory: string; count: number; seconds: number; mergeAndSplit: boolean; state: "queued" | "running" | "completed" | "failed"; status: string; methods?: string; output?: string };
export function VideoSeparationPage() {
  const [tab, setTab] = useState("processing");
  const active = useWorkspacePageActive();
  return <Tabs value={tab} onValueChange={value => setTab(String(value))} className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
    <WorkspaceNavigation label="视频处理页面"><TabsList aria-label="视频处理页面"><TabsTrigger value="processing">视频处理</TabsTrigger><TabsTrigger value="compression">视频压缩</TabsTrigger></TabsList></WorkspaceNavigation>
    <TabsContent value="processing" keepMounted className="flex min-h-0 flex-col overflow-auto data-[hidden]:hidden"><WorkspacePageActivity active={active && tab === "processing"}><VideoProcessingTasks /></WorkspacePageActivity></TabsContent>
    <TabsContent value="compression" keepMounted className="flex min-h-0 flex-col overflow-auto data-[hidden]:hidden"><WorkspacePageActivity active={active && tab === "compression"}><VideoCompressionPage /></WorkspacePageActivity></TabsContent>
  </Tabs>;
}

function VideoProcessingTasks() {
  const [directory, setDirectory] = useState("");
  const [seconds, setSeconds] = useState(45);
  const [mergeAndSplit, setMergeAndSplit] = useState(true);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [paused, setPaused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  useNotification(error, "error", "操作失败");
  const update = (dir: string, patch: Partial<Task>) =>
    setTasks((current) => current.map((t) => (t.id === dir ? { ...t, ...patch } : t)));
  useEffect(() => service.subscribe(value => update(value.id, {status: value.message})), []);
  async function chooseDirectory() {
    try {
      const selected = await service.choose();
      if (selected) {
        setDirectory(selected);
        setError("");
      }
    } catch (e) {
      setError(String(e));
    }
  }
  async function add() {
    setAdding(true);
    setError("");
    try {
      if (mergeAndSplit && (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600))
        throw new Error("请输入 1–3600 的整数秒数");
      if (tasks.some(t => t.directory === directory && t.mergeAndSplit === mergeAndSplit && (!mergeAndSplit || t.seconds === seconds))) throw new Error('相同目录和处理设置已在列表中');
      const result = await service.scan(directory);
      setTasks((current) => [...current, { ...result, id: crypto.randomUUID(), seconds, mergeAndSplit, state: "queued", status: "待处理" }]);
      setDirectory("");
    } catch (e) {
      setError(String(e));
    } finally {
      setAdding(false);
    }
  }
  async function run() {
    setBusy(true);
    setError("");
    try {
      for (const task of tasks.filter((t) => !t.output)) {
        update(task.id, { state: "running", status: task.mergeAndSplit ? "合并与分割中…" : "检查与优化码率中…" });
        try {
          const started = performance.now();
          const result = await service.run(task.directory, task.seconds, task.id, task.mergeAndSplit);
          const elapsed = Math.ceil((performance.now() - started) / 1000);
          const time = elapsed < 60 ? `${elapsed} 秒` : `${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒`;
          const methods = result.stats && Object.entries({
            [task.mergeAndSplit ? "直切" : "复制"]: result.stats.copied,
            ...result.stats.encoded,
            复用: result.stats.reused,
          }).filter(([, count]) => count > 0).map(([name, count]) => `${name} ${count} 集`).join(" · ");
          update(task.id, { output: result.output, state: "completed", status: `完成 ${result.count} 集 · ${time}`, methods });
        } catch (e) {
          update(task.id, { state: "failed", status: "失败：" + String(e) });
        }
      }
    } finally {
      setBusy(false); setPaused(false);
    }
  }
  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <WorkspaceActions label="视频处理操作">
        <form
          className="flex w-full min-w-0 flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <div className="min-w-0 max-w-xl flex-1">
            <label className="sr-only" htmlFor="video-directory">
              视频目录
            </label>
            <InputGroup className="h-7">
              <InputGroupInput
                id="video-directory"
                className="text-xs md:text-xs"
                value={directory}
                readOnly
                placeholder="选择包含剧集视频的目录"
              />
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="xs"
                  type="button"
                  aria-label="选择视频目录"
                  className="text-xs"
                  disabled={adding}
                  onClick={chooseDirectory}
                >
                  <Folder />
                  选择
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Switch id="video-merge-split" checked={mergeAndSplit} onCheckedChange={setMergeAndSplit} disabled={adding} />
            <label htmlFor="video-merge-split" className="text-xs">合并并分割</label>
            <Tooltip>
              <TooltipTrigger render={<Button type="button" size="icon-sm" variant="ghost" className="text-muted-foreground" />}>
                <InfoIcon className="size-3.5" />
                <span className="sr-only">处理说明</span>
              </TooltipTrigger>
              <TooltipContent>
                {mergeAndSplit ? "达到设定时长的原集和单独的短集完整保留。只合并分割连续短集，末段不足时并入同组上一集。优先无损直切，需转码时自动尝试显卡加速，成片视频码率不低于 4 Mbps。" : "保留原集数和时长，仅优化低于 4 Mbps 或无法读取码率的视频，合格视频原样复制。"}
                结果保存到同级新目录，保留原视频。
              </TooltipContent>
            </Tooltip>
          </div>
          <div className="flex items-center gap-1">
            <label htmlFor="video-seconds" className="sr-only">
              每集秒数
            </label>
            <Input
              id="video-seconds"
              type="number"
              min={1}
              max={3600}
              step={1}
              className="h-7 w-20 text-xs md:text-xs"
              aria-label="每集秒数"
              value={seconds}
              disabled={!mergeAndSplit || adding}
              onChange={(e) => setSeconds(Number(e.target.value))}
            />
            <span className="text-xs text-muted-foreground">秒 / 集</span>
          </div>
          <Button type="submit" size="sm" variant="outline" disabled={!directory || adding}>
            {adding ? "扫描中…" : "添加"}
          </Button>
          <span aria-hidden="true" className="ml-auto mx-1 h-4 w-px shrink-0 bg-border" />
          <Button
            type="button"
            size="sm"
            disabled={busy || adding || !tasks.some((t) => !t.output)}
            onClick={() => void run()}
          >
            {busy ? "处理中…" : "开始处理"}
          </Button>
          {busy && <Button type="button" size="sm" variant="outline" onClick={async () => {try {await service.pause(!paused);setPaused(!paused);}catch(e){setError(String(e));}}}>{paused ? '继续' : '暂停'}</Button>}
        </form>
      </WorkspaceActions>
      <Table stickyActions className="min-w-[700px] table-fixed" containerClassName="min-h-0 overflow-auto">
        <TableHeader>
          <TableRow>
            <TableHead>目录</TableHead>
            <TableHead className="w-16">集数</TableHead>
            <TableHead className="w-40">处理方式</TableHead>
            <TableHead className="w-20">秒 / 集</TableHead>
            <TableHead className="w-48">状态</TableHead>
            <TableHead className="w-24">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {tasks.map((t) => (
            <TableRow key={t.id}>
              <TableCell><OverflowText>{t.directory}</OverflowText></TableCell>
              <TableCell>{t.count}</TableCell>
              <TableCell>{t.mergeAndSplit ? "合并分割并优化码率" : "仅检查并优化码率"}</TableCell>
              <TableCell>{t.mergeAndSplit ? t.seconds : ""}</TableCell>
              <TableCell aria-live="polite">
                <StatusTag tone={taskStatusTone(t.state)}><OverflowText>{t.status}</OverflowText></StatusTag>
                {t.methods && <OverflowText className="text-xs text-muted-foreground">{t.methods}</OverflowText>}
              </TableCell>
              <TableCell>
                {t.output ? (
                  <Button size="xs" variant="ghost" onClick={() => void service.open(t.output!)}>
                    打开结果
                  </Button>
                ) : (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      setTasks((current) =>
                        current.filter((item) => item.id !== t.id),
                      )
                    }
                  >
                    移除
                  </Button>
                )}
              </TableCell>
            </TableRow>
          ))}
          {!tasks.length && (
            <TableRow>
              <TableCell colSpan={6} className="p-3">
                <StateView
                  variant={adding ? "loading" : directory ? "folder" : "video"}
                  title={adding ? "正在扫描视频" : directory ? "已选择视频目录" : "暂无视频处理任务"}
                  description={adding ? "正在读取目录中的视频文件" : directory ? "确认顶部处理方式后添加任务" : "选择一个包含剧集视频的目录"}
                  action={!adding && (
                    <Button size="sm" variant="outline" onClick={directory ? add : chooseDirectory}>
                      {directory ? <DocumentAddIcon data-icon="inline-start" /> : <FolderOpenIcon data-icon="inline-start" />}
                      {directory ? "添加任务" : "选择目录"}
                    </Button>
                  )}
                />
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </main>
  );
}
