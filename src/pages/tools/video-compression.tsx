import { StatusTag } from "@/components/ui/status-tag";
import { taskStatusTone } from "@/pages/shared/task-status-tone";
import { Progress } from "@/components/ui/progress";
import { ManagementTableSkeleton } from "@/pages/shared/management-skeleton";
import { StateView } from "@/components/ui/state-view";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell, TableCaption } from "@/components/ui/table";
import { useEffect, useState } from "react";
import { RefreshIcon, FolderOpenIcon as FolderOpen } from "@/components/ui/solar-icons";
import { Button } from "@/components/ui/button";
import { OverflowText } from "@/components/ui/overflow-text";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { WorkspaceActions } from "@/components/workspace-toolbar";
import { videoCompression as service, type CompressionState } from "@/platforms/video-separation/compression-service";

const mb = 1024 * 1024;
const size = (bytes: number) => `${(bytes / mb).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} MB`;
const labels = { ready: "待压缩", queued: "等待中", running: "压缩中", success: "已完成", "target-unmet": "未达标", failed: "失败", cancelled: "已停止" };

export function VideoCompressionPage() {
  const [state, setState] = useState<CompressionState>({ status: "idle", items: [], message: "添加视频后开始压缩" });
  const [targetMB, setTargetMB] = useState("10");
  const [strictLossless, setStrictLossless] = useState(false);
  const [ready, setReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true, receivedEvent = false;
    const receive = (value: CompressionState) => {
      if (!active) return;
      setState(value); setReady(true);
      if (value.status === "running") {
        if (value.effort) setStrictLossless(value.effort !== "balanced");
        if (value.targetBytes) setTargetMB(String(value.targetBytes / mb));
      }
    };
    const unsubscribe = service.subscribe(value => { receivedEvent = true; receive(value); });
    void service.state().then(value => { if (!receivedEvent) receive(value); }).catch(reason => { if (active) setError(String(reason)); });
    return () => { active = false; unsubscribe(); };
  }, [attempt]);
  async function action(work: () => Promise<unknown>) {
    setPending(true); setError("");
    try { await work(); } catch (reason) { setError(String(reason)); } finally { setPending(false); }
  }
  const chooseVideos = () => void action(() => service.choose());
  const running = state.status === "running";
  const targetBytes = Math.floor(Number(targetMB) * mb);
  const invalid = !Number.isSafeInteger(targetBytes) || targetBytes < 1024 || targetBytes > 1024 ** 4;
  const loading = !ready && !error;
  const disabled = !ready || pending || running;
  const items = state.items ?? [];
  const completed = items.filter(item => item.status === "success").length;
  const originalBytes = items.reduce((total, item) => total + (item.source?.bytes ?? 0), 0);
  const savedBytes = items.reduce((total, item) => total + (item.result ? item.result.inputBytes - item.result.outputBytes : 0), 0);
  return <main className="video-compression-theme flex min-h-0 flex-1 flex-col text-foreground [&>p]:px-4 [&>p]:pt-2">
    <WorkspaceActions label="批量压缩操作">
      <div className="video-compression-theme flex items-center gap-2 text-foreground">
      <div className="video-compression-theme flex items-center gap-2">
        <label htmlFor="compression-target" className="whitespace-nowrap text-sm">每个视频小于</label>
        <Input id="compression-target" type="number" min={0.001} max={1048576} step="any" value={targetMB} disabled={disabled} aria-invalid={invalid} onChange={event => setTargetMB(event.target.value)} className="h-7 w-20 tabular-nums" /><span className="text-sm text-muted-foreground">MB</span>
      </div>
      {running ? <Button size="sm" variant="outline" disabled={pending} onClick={() => void action(() => service.cancel())}>停止全部</Button>
        : <Button size="sm" disabled={disabled || !items.some(item => item.source) || invalid} onClick={() => void action(() => service.start(targetBytes, strictLossless ? "fast" : "balanced"))}>开始压缩{items.length ? `（${items.filter(item => item.source).length}）` : ""}</Button>}
      <Button size="sm" variant="outline" disabled={disabled} onClick={chooseVideos}>添加视频</Button>
      <div className="video-compression-theme flex items-center gap-2 px-2"><Switch id="compression-lossless" checked={strictLossless} onCheckedChange={setStrictLossless} disabled={disabled} /><label htmlFor="compression-lossless" className="whitespace-nowrap text-sm">严格无损</label></div>
      {state.outputDirectory && <Button size="sm" variant="ghost" disabled={pending} onClick={() => void action(() => service.openOutput())}><FolderOpen aria-hidden="true" />打开结果目录</Button>}
      </div>
    </WorkspaceActions>
    {strictLossless && <p className="text-sm text-muted-foreground">严格无损可能无法达到体积上限</p>}
    {invalid && <p role="alert" className="text-sm text-destructive">体积上限须在 1 KB 到 1 TB 之间</p>}
    {error && <p role="alert" className="break-all text-sm text-destructive">{error.replace(/[。.]$/, "")}</p>}
    <section aria-label="视频列表" className="flex min-h-0 flex-1 flex-col" aria-busy={loading || running}>
      <div className="flex shrink-0 flex-wrap items-center gap-3 px-4 py-1.5">
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums"><span>{items.length} 个视频</span><span className="text-muted-foreground">共 {size(originalBytes)}</span>{savedBytes > 0 && <span className="text-muted-foreground">已节省 {size(savedBytes)}</span>}</p>
        <p role="status" aria-live="polite" className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{running ? `已完成 ${completed} / ${items.length} 个` : state.message.replace(/[。.]$/, "")}</p>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => void action(() => service.remove())}>清空列表</Button>
      </div>
      <Table stickyActions className="min-w-[760px] table-fixed" containerClassName="min-h-0 overflow-auto">
        <TableCaption className="sr-only">批量视频压缩进度与结果</TableCaption>
        <colgroup><col /><col className="w-24" /><col className="w-24" /><col className="w-44" /><col className="w-36" /><col className="w-16" /></colgroup>
        <TableHeader><TableRow><TableHead scope="col">视频</TableHead><TableHead scope="col">原大小</TableHead><TableHead scope="col">输出大小</TableHead><TableHead scope="col">状态</TableHead><TableHead scope="col">步骤进度</TableHead><TableHead scope="col">操作</TableHead></TableRow></TableHeader>
        <TableBody data-skeleton-transition>
          {loading && <ManagementTableSkeleton columns={["w-32", "w-12", "w-12", "w-14", "w-4/5", "w-10"]} />}
          {items.map(item => {
          const active = item.status === "running";
          const percent = Math.min(100, Math.max(0, item.progress?.percent ?? 0));
          const note = active ? item.message.replace(/^第一遍：/, "分析：").replace(/^第二遍：/, "编码：")
            : item.status === "failed" || item.status === "target-unmet" ? item.message.replace(/[。.]$/, "")
            : item.result?.method === "原样复制" ? "已原样保存" : "";
          return <TableRow key={item.id}>
            <TableCell><div title={`${item.file}${item.source ? `\n${item.source.width} × ${item.source.height}，${Math.round(item.source.duration)} 秒` : ""}`}><OverflowText>{item.name}</OverflowText></div></TableCell>
            <TableCell className="tabular-nums">{item.source ? size(item.source.bytes) : ""}</TableCell>
            <TableCell className="tabular-nums">{item.result ? size(item.result.outputBytes) : ""}</TableCell>
            <TableCell>
              <StatusTag tone={item.status === "target-unmet" ? "error" : item.status === "ready" ? "waiting" : taskStatusTone(item.status)}
                title={note || undefined}>
                <OverflowText>{active && note ? note : labels[item.status]}</OverflowText>
              </StatusTag>
            </TableCell>
            <TableCell>
              {active ? <div className="flex items-center gap-2">
                <Progress
                  className="min-w-0 flex-1"
                  aria-label={`${item.name} 当前步骤进度`}
                  value={item.progress?.percent === undefined ? null : percent}
                />
                <span className="w-10 text-right text-muted-foreground">{item.progress?.percent !== undefined ? `${Math.floor(percent)}%` : ""}</span>
              </div> : ""}
            </TableCell>
            <TableCell><Button size="xs" variant="ghost" disabled={disabled} aria-label={`移除 ${item.name}`} onClick={() => void action(() => service.remove(item.id))}>移除</Button></TableCell>
          </TableRow>;
        })}{!loading && !items.length && <TableRow><TableCell colSpan={6} className="p-3">
          <StateView
            variant={ready ? "video" : "error"}
            title={ready ? "暂无视频" : "无法读取视频列表"}
            description={ready ? "添加视频后可设置目标大小并批量压缩" : "请检查视频处理服务"}
            action={ready ? (
              <Button size="sm" variant="outline" disabled={disabled} onClick={chooseVideos}>添加视频</Button>
            ) : (
              <Button size="sm" variant="outline" onClick={() => { setError(""); setAttempt(n => n + 1); }}><RefreshIcon data-icon="inline-start" />重试</Button>
            )}
          />
        </TableCell></TableRow>}</TableBody>
      </Table>
    </section>
  </main>;
}
