import { StateView } from "@/components/ui/state-view";
import { ManagementStatusSkeleton, ManagementTableSkeleton } from "@/pages/shared/management-skeleton";
import { FailureTooltip } from "@/components/ui/failure-tooltip";
import { OverflowText } from "@/components/ui/overflow-text";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { RefreshIcon, CheckCircleIcon as CheckCircle, DangerTriangleIcon as DangerTriangle } from "@/components/ui/solar-icons";
import { toast } from "@/components/ui/notifications";

import { WorkspaceActions, useWorkspacePageActive } from "@/components/workspace-toolbar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import {
  wechatMiniProgramBaiduUploadService,
  type WechatMiniProgramDirectUploadTask,
  type WechatMiniProgramDirectUploadTaskState,
  type WechatMiniProgramDirectUploadWorkspace,
} from "@/platforms/wechat-miniprogram-drama/baidu-upload-service";

const stateLabels: Record<WechatMiniProgramDirectUploadTaskState, string> = {
  queued: "等待处理",
  inspecting: "检查资源",
  downloading: "下载中",
  processing: "处理视频",
  "waiting-login": "等待登录",
  uploading: "上传中",
  completed: "已完成",
  failed: "失败",
  interrupted: "已中断",
};

function stateVariant(state: WechatMiniProgramDirectUploadTaskState) {
  if (state === "completed") return "secondary" as const;
  if (state === "failed" || state === "interrupted") return "destructive" as const;
  if (["inspecting", "downloading", "processing", "waiting-login", "uploading"].includes(state)) {
    return "default" as const;
  }
  return "outline" as const;
}

function formatDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function browserLabel(workspace: WechatMiniProgramDirectUploadWorkspace) {
  switch (workspace.browser.loginState) {
    case "logged-in":
      return "微信已登录";
    case "login-required":
      return "等待微信登录";
    case "unknown":
      return "正在确认登录";
    default:
      return "微信浏览器未打开";
  }
}

function TaskProgress({ task }: { task: WechatMiniProgramDirectUploadTask }) {
  if (task.state === "uploading") {
    const total = Math.max(1, task.uploadTotalCount);
    const value = Math.round((task.uploadCompletedCount / total) * 100);
    return (
      <div className="flex min-w-0 items-center gap-2">
        <div className="flex shrink-0 items-center gap-2 text-xs tabular-nums">
          <span>
            上传 {task.uploadCompletedCount}/{task.uploadTotalCount}
          </span>
          <span className="text-muted-foreground">{value}%</span>
        </div>
        <Progress className="min-w-8 flex-1" aria-label={`上传进度 ${value}%`} value={value} />
      </div>
    );
  }
  if (task.state === "processing") {
    return <OverflowText className="w-full text-xs text-muted-foreground">{task.processingProgress ?? "正在准备视频"}</OverflowText>;
  }
  if (task.state === "downloading") {
    return <span className="text-xs text-muted-foreground">正在检查并下载资源</span>;
  }
  if (task.state === "completed") {
    return <span className="text-xs">{task.uploadTotalCount} 集已上传</span>;
  }
  return <span className="text-xs text-muted-foreground">—</span>;
}

export function WechatMiniProgramBaiduUploadWindow() {
  const active = useWorkspacePageActive();
  const [workspace, setWorkspace] = useState<WechatMiniProgramDirectUploadWorkspace | null>(null);
  const [loading, setLoading] = useState(true);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [dramaName, setDramaName] = useState("");
  const [optimize, setOptimize] = useState(false);
  const [split, setSplit] = useState(false);
  const [seconds, setSeconds] = useState("61");
  const [shareText, setShareText] = useState("");
  const [miniProgramIds, setMiniProgramIds] = useState<string[]>([]);
  const accounts = workspace?.browser.accounts ?? [];
  const activeTaskIds = workspace?.queue.activeTaskIds ?? (workspace?.queue.activeTaskId ? [workspace.queue.activeTaskId] : []);
  const accountOptions = accounts.map(account => ({ value: account.id, label: account.name }));

  useEffect(() => {
    // Refreshes may remove stale accounts, but must not reselect an account
    // the user deliberately unchecked (including after clearing all).
    setMiniProgramIds(selected => {
      const valid = selected.filter(id => workspace?.browser.accounts.some(account => account.id === id));
      return valid.length === selected.length ? selected : valid;
    });
  }, [workspace?.browser.accounts]);

  const openCreateDrawer = () => {
    if (!miniProgramIds.length && accounts.some(account => account.id === workspace?.browser.currentAccountId)) {
      setMiniProgramIds([workspace!.browser.currentAccountId!]);
    }
    setDrawerOpen(true);
  };

  const refresh = useCallback(async (silent = false) => {
    try {
      setWorkspace(await wechatMiniProgramBaiduUploadService.workspace());
    } catch (error) {
      if (!silent) {
        toast.error("无法读取视频集合上传任务", {
          description: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const unsubscribe = wechatMiniProgramBaiduUploadService.onWorkspaceChanged(setWorkspace);
    const interval = window.setInterval(() => void refresh(true), 3000);
    return () => {
      unsubscribe();
      window.clearInterval(interval);
    };
  }, [refresh]);

  const queuedTaskCount = useMemo(
    () => workspace?.tasks.filter((task) => task.state === "queued").length ?? 0,
    [workspace],
  );

  const runAction = async (
    key: string,
    action: () => Promise<WechatMiniProgramDirectUploadWorkspace>,
    success?: string,
  ) => {
    if (pendingAction) return false;
    setPendingAction(key);
    try {
      setWorkspace(await action());
      if (success) toast.success(success);
      return true;
    } catch (error) {
      toast.error("操作失败", {
        description: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      setPendingAction(null);
    }
  };

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    const created = await runAction(
      "create",
      () => wechatMiniProgramBaiduUploadService.createTask({
        dramaName, shareText, miniProgramIds,
        videoProcessing: optimize ? (split ? "split" : "bitrate") : undefined,
        splitSeconds: optimize && split ? Number(seconds) : undefined,
      }),
      `已创建 ${miniProgramIds.length} 个账号上传任务`,
    );
    if (created) {
      setDramaName("");
      setShareText("");
      setDrawerOpen(false);
    }
  };

  const initialLoading = loading && !workspace;

  return (
    <main className="flex h-full min-h-0 flex-col bg-background font-workspace text-sm text-foreground [&_[data-slot=button]]:text-xs">
          {!initialLoading && <WorkspaceActions label="视频集合上传操作">
            <Button type="button" size="sm" className="h-7 px-3 text-xs" aria-label="新建任务" title="新建任务" onClick={openCreateDrawer}>新建任务</Button>
          </WorkspaceActions>}
          {!initialLoading && <div role="toolbar" aria-label="视频集合上传队列控制" className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
            <Button
              type="button"
              size="sm" className="h-7 px-3 text-xs"
              aria-label="打开微信浏览器" title="打开微信浏览器"
              variant="outline"
              disabled={pendingAction !== null}
              onClick={() =>
                void runAction("focus-browser", () =>
                  wechatMiniProgramBaiduUploadService.focusBrowser(),
                )
              }
            >
              {workspace?.browser.launched ? "打开浏览器" : "微信登录"}

            </Button>
            {workspace?.browser.launched ? (
              <Button
                type="button"
                size="sm" className="h-7 px-3 text-xs" aria-label="关闭浏览器" title="关闭浏览器"
                variant="ghost"
                disabled={pendingAction !== null || activeTaskIds.length > 0}
                onClick={() =>
                  void runAction(
                    "close-browser",
                    () => wechatMiniProgramBaiduUploadService.closeBrowser(),
                    "上传浏览器已关闭",
                  )
                }
              >
                关闭浏览器
              </Button>
            ) : null}
            <Button type="button" size="sm" variant="outline" className="h-7 px-3 text-xs"
              disabled={pendingAction !== null || activeTaskIds.length > 0}
              onClick={() => void runAction("refresh-accounts", () => wechatMiniProgramBaiduUploadService.refreshAccounts(), "小程序列表已刷新")}>
              {pendingAction === "refresh-accounts" ? <Spinner className="size-3" /> : null}刷新小程序
            </Button>
            <Button
              type="button"
              size="sm" className="h-7 px-3 text-xs" aria-label={workspace?.queue.running ? "暂停接续" : "开始队列"} title={workspace?.queue.running ? "暂停接续" : "开始队列"}
              variant={workspace?.queue.running ? "outline" : "default"}
              disabled={
                pendingAction !== null || (!workspace?.queue.running && queuedTaskCount === 0)
              }
              onClick={() =>
                void runAction(
                  "queue",
                  workspace?.queue.running
                    ? () => wechatMiniProgramBaiduUploadService.pauseQueue()
                    : () => wechatMiniProgramBaiduUploadService.startQueue(),
                  workspace?.queue.running ? "当前任务结束后暂停" : "队列已开始",
                )
              }
            >
              {workspace?.queue.running ? "暂停接续" : "开始队列"}
            </Button>
            {activeTaskIds.length ? (
              <Button
                type="button"
                size="sm" className="h-7 px-3 text-xs" aria-label="终止执行中任务" title="终止执行中任务"
                variant="destructive"
                disabled={pendingAction !== null}
                onClick={() =>
                  void runAction(
                    "cancel-active",
                    () => wechatMiniProgramBaiduUploadService.cancelActiveTask(),
                    "执行中的任务已终止",
                  )
                }
              >
                终止执行中任务
              </Button>
            ) : null}
          </div>}
      <header className="shrink-0 border-b px-4 py-2" data-skeleton-transition>
        {initialLoading ? (
          <ManagementStatusSkeleton label="正在读取视频集合上传任务" />
        ) : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={`size-2 rounded-full ${
                  workspace?.browser.loginState === "logged-in"
                    ? "bg-emerald-500"
                    : workspace?.browser.loginState === "login-required"
                      ? "bg-amber-500"
                      : "bg-muted-foreground/40"
                }`}
              />
              {workspace ? browserLabel(workspace) : "正在检查浏览器"}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={`size-2 rounded-full ${workspace?.queue.running ? "bg-sky-500" : "bg-muted-foreground/40"}`}
              />
              {workspace?.queue.running ? "队列运行中" : "队列已暂停"}
            </span>
            <span className="text-muted-foreground">待处理 {queuedTaskCount} 个</span>
            <span className="text-muted-foreground">执行中 {activeTaskIds.length}/2</span>
            <span className="text-muted-foreground">可选小程序 {accounts.length} 个</span>
            {workspace?.queue.error ? (
              <OverflowText as="span" className="max-w-64 truncate text-destructive" title={workspace.queue.error}>
                {workspace.queue.error}
              </OverflowText>
            ) : null}

          </div>
        )}
      </header>

      <section className="min-h-0 flex-1 overflow-auto" data-skeleton-transition>
        {initialLoading || Boolean(workspace?.tasks.length) ? (
          <div className="h-full">
            <Table containerClassName="h-full" stickyActions aria-busy={initialLoading} className="min-w-[960px] table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-12">序号</TableHead>
                  <TableHead>剧目</TableHead>
                  <TableHead className="w-36">目标小程序</TableHead>
                  <TableHead className="w-16">集数</TableHead>
                  <TableHead className="w-22">状态</TableHead>
                  <TableHead className="w-44">进度</TableHead>
                  <TableHead className="w-28">更新时间</TableHead>
                  <TableHead className="w-28">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {initialLoading && (
                  <ManagementTableSkeleton
                    columns={["w-5", "w-3/4 max-w-36", "w-24", "w-9", "h-4 w-14 rounded-full", "h-1.5 w-4/5 rounded-full", "w-16", "h-5 w-12"]}
                  />
                )}
                {workspace?.tasks.map((task) => {
                  const active = activeTaskIds.includes(task.id);
                  return (
                    <TableRow key={task.id} data-active={active || undefined}>
                      <TableCell className="text-xs tabular-nums text-muted-foreground">
                        {task.queueOrder}
                      </TableCell>
                      <TableCell className="min-w-0">
                        <OverflowText className="w-full text-xs font-medium">{task.dramaName}</OverflowText>
                        {task.videoProcessing && <div className="text-xs text-muted-foreground">
                          {task.videoProcessing === "split" ? `码率优化 · ${task.splitSeconds} 秒分割` : "仅优化码率"}
                        </div>}
                      </TableCell>
                      <TableCell className="min-w-0">
                        {!active && ["queued", "failed", "interrupted"].includes(task.state) ? (
                          <Select value={task.miniProgramId ?? ""} items={accountOptions}
                            disabled={pendingAction !== null || !accounts.length}
                            onValueChange={value => { if (value) void runAction(`account:${task.id}`, () => wechatMiniProgramBaiduUploadService.setTaskAccount(task.id, value)); }}>
                            <SelectTrigger size="xs" className="w-full" aria-label={`为${task.dramaName}选择小程序`}><SelectValue placeholder={task.miniProgramName ?? "请选择小程序"} /></SelectTrigger>
                            <SelectContent>{accounts.map(account => <SelectItem key={account.id} value={account.id}>{account.name}</SelectItem>)}</SelectContent>
                          </Select>
                        ) : <OverflowText className="w-full text-xs">{task.miniProgramName ?? task.uploadAccountLabel ?? "未指定小程序"}</OverflowText>}
                      </TableCell>
                      <TableCell className="text-xs tabular-nums">
                        {task.uploadTotalCount ? `${task.uploadTotalCount} 集` : task.inferredEpisodeCount ? `${task.inferredEpisodeCount} 集` : "自动识别"}
                      </TableCell>
                      <TableCell>
                        <FailureTooltip reason={task.error}><Badge variant={stateVariant(task.state)}>
                          {active && !["failed", "completed", "interrupted"].includes(task.state) ? (
                            <Spinner className="size-3" />
                          ) : task.state === "completed" ? (
                            <CheckCircle className="size-3" />
                          ) : ["failed", "interrupted"].includes(task.state) ? (
                            <DangerTriangle className="size-3" />
                          ) : null}
                          {stateLabels[task.state]}
                        </Badge></FailureTooltip>
                      </TableCell>
                      <TableCell>
                        <TaskProgress task={task} />
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {formatDateTime(task.updatedAt)}
                      </TableCell>
                      <TableCell>
                        <div className="flex justify-start gap-1">
                          {["failed", "interrupted"].includes(task.state) ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={pendingAction !== null || active || !task.miniProgramId}
                              onClick={() =>
                                void runAction(
                                  `retry:${task.id}`,
                                  () => wechatMiniProgramBaiduUploadService.retryTask(task.id),
                                  "任务已重新开始处理",
                                )
                              }
                            >
                              重试
                            </Button>
                          ) : null}
                          {!active ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              className="text-destructive"
                              disabled={pendingAction !== null}
                              onClick={() =>
                                void runAction(`delete:${task.id}`, () =>
                                  wechatMiniProgramBaiduUploadService.deleteTask(task.id),
                                )
                              }
                            >
                              删除
                            </Button>
                          ) : null}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        ) : !workspace ? (
          <StateView className="h-full" variant="error" title="无法读取上传任务"
            action={<Button size="sm" variant="outline" onClick={() => { setLoading(true); void refresh(); }}><RefreshIcon data-icon="inline-start" />重试</Button>} />
        ) : (
          <StateView
            variant="upload"
            className="h-full min-h-64"
            title="还没有视频集合上传任务"
            description="登录微信后选择目标小程序，再填写剧名和百度网盘链接"
            action={
              <Button size="sm" type="button" onClick={openCreateDrawer}>
                新建第一个任务
              </Button>
            }
          />
        )}
      </section>



      <Drawer swipeDirection="right" open={drawerOpen && active} onOpenChange={setDrawerOpen}>
        <DrawerContent className="[--drawer-content-width:min(420px,92vw)] data-[swipe-axis=x]:[--drawer-content-width:min(420px,92vw)] data-[swipe-axis=x]:sm:[--drawer-content-width:420px] motion-reduce:transition-none">
          <form className="flex min-h-0 flex-1 flex-col" onSubmit={handleCreate}>
            <DrawerHeader className="border-b px-5 py-4">
              <DrawerTitle>新建视频集合上传任务</DrawerTitle>
              <DrawerDescription className="leading-5">
                同一部剧可同时选择多个小程序，每个小程序分别创建一条任务。按队列顺序上传，完成后自动切换账号。
              </DrawerDescription>
            </DrawerHeader>
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-5">
              <div className="grid gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span id="direct-upload-accounts-label" className="text-sm font-medium">目标小程序（可多选）</span>
                  <span className="text-xs text-muted-foreground" aria-live="polite">已选 {miniProgramIds.length}/{accounts.length}</span>
                </div>
                {accounts.length > 0 ? <div className="rounded-md border">
                  <div className="flex items-center justify-between border-b px-3 py-2">
                    <label className="flex cursor-pointer items-center gap-2 text-xs">
                      <Checkbox checked={miniProgramIds.length === accounts.length}
                        indeterminate={miniProgramIds.length > 0 && miniProgramIds.length < accounts.length}
                        disabled={pendingAction === "create"}
                        onCheckedChange={checked => setMiniProgramIds(checked ? accounts.map(account => account.id) : [])} />
                      全选
                    </label>
                    <Button type="button" size="xs" variant="ghost" disabled={!miniProgramIds.length || pendingAction === "create"}
                      onClick={() => setMiniProgramIds([])}>清空</Button>
                  </div>
                  <div role="group" aria-labelledby="direct-upload-accounts-label" className="max-h-48 overflow-y-auto p-1">
                    {accounts.map(account => <label key={account.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-2 hover:bg-muted/60">
                      <Checkbox checked={miniProgramIds.includes(account.id)} disabled={pendingAction === "create"}
                        onCheckedChange={checked => setMiniProgramIds(selected => checked
                          ? [...new Set([...selected, account.id])]
                          : selected.filter(id => id !== account.id))} />
                      <span className="min-w-0 break-words text-xs">{account.name}</span>
                      {account.current ? <Badge variant="outline" className="ml-auto shrink-0">当前</Badge> : null}
                    </label>)}
                  </div>
                </div> : null}
                {miniProgramIds.length > 0 ? <p className="text-xs leading-5 text-muted-foreground">将创建 {miniProgramIds.length} 条任务，各账号的进度和重试互不影响。</p> : null}
                {!accounts.length ? <p className="text-xs leading-5 text-muted-foreground">请先点击“微信登录”，完成登录后点击“刷新小程序”。</p> : null}
              </div>
              <div className="grid gap-2">
                <label className="text-sm font-medium" htmlFor="direct-upload-drama-name">
                  剧目名称
                </label>
                <Input
                  id="direct-upload-drama-name"
                  autoFocus
                  value={dramaName}
                  onChange={(event) => setDramaName(event.target.value)}
                  placeholder="用于本地目录和上传文件名"
                />
              </div>
              <div className="grid gap-2">
                <label className="text-sm font-medium" htmlFor="direct-upload-share-text">
                  百度网盘分享内容
                </label>
                <Textarea
                  id="direct-upload-share-text"
                  className="min-h-40 resize-y leading-5"
                  value={shareText}
                  onChange={(event) => setShareText(event.target.value)}
                  placeholder="粘贴包含分享链接和提取码的完整文本"
                />
              </div>
              <fieldset className="grid gap-3 rounded-lg border p-3 text-sm" disabled={pendingAction === "create"}>
                <label className="flex items-center gap-2">
                  <Checkbox checked={optimize} onCheckedChange={value => setOptimize(value === true)} />
                  上传前优化码率（最低 4 Mbps）
                </label>
                {optimize && <>
                  <label className="flex items-center gap-2">
                    <Checkbox checked={split} onCheckedChange={value => setSplit(value === true)} />
                    合并并分割
                  </label>
                  {split && <label className="flex items-center gap-2">
                    每集目标时长
                    <Input className="w-24" type="number" required min={1} max={3600} step={1}
                      value={seconds} onChange={event => setSeconds(event.target.value)} />
                    秒
                  </label>}
                  <p className="text-xs leading-5 text-muted-foreground">
                    {split ? "达到设定时长的原集和单独的短集完整保留。只合并分割连续短集，末段不足时并入同组上一集。" : "保留原集数和时长，码率合格的原样复制。"}
                  </p>
                </>}
              </fieldset>
              <div className="rounded-lg bg-muted/60 px-3 py-3 text-xs leading-5 text-muted-foreground">
                无需填写总集数。系统按第 1
                集到识别出的最大集数检查连续性；发现缺集或重复集数时，任务会在下载前失败
              </div>
              <div className="rounded-lg border px-3 py-3 text-xs leading-5">
                此功能只进入微信“视频上传”页面，不会填写剧目信息，也不会提交审核
              </div>
            </div>
            <DrawerFooter className="border-t px-5 py-4">
              <Button
                type="submit"
                disabled={pendingAction !== null || !dramaName.trim() || !shareText.trim() || !miniProgramIds.length || !miniProgramIds.every(id => accounts.some(account => account.id === id))}
              >
                {pendingAction === "create" ? <Spinner /> : null}
                {miniProgramIds.length > 1 ? `创建 ${miniProgramIds.length} 条任务` : "加入任务队列"}
              </Button>
              <DrawerClose className="inline-flex h-9 items-center justify-center rounded-md border bg-background px-4 text-sm font-medium transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                取消
              </DrawerClose>
            </DrawerFooter>
          </form>
        </DrawerContent>
      </Drawer>
    </main>
  );
}
