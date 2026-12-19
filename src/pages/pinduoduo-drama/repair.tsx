import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Textarea } from "@/components/ui/textarea";
import { RebuildStatus, ReuseApprovedDialog } from "./repair-progress";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { FilterSearchField, FilterToolbar } from "@/components/filter-controls";
import { ListFilterSelect } from "@/components/list-filter-menu";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge } from "@/components/ui/badge";
import { StateView } from "@/components/ui/state-view";
import { OverflowText } from "@/components/ui/overflow-text";
import { FolderOpenIcon, RefreshIcon, DownloadIcon, TrashIcon } from "@/components/ui/solar-icons";
import { RepairGuide } from "./repair-guide";
import { RepairAccounts } from "./repair-accounts";
import { McpIcon } from "@/components/mcp-icon";
import { toast } from "@/components/ui/notifications";
import { WorkspaceActions, useWorkspacePageActive } from "@/components/workspace-toolbar";
import {
  auditLabel,
  rebuildLabel,
  episodesService as api,
  type RepairDrama,
  type RepairEpisode,
  type RepairReview,
  type RepairWorkCheck,
} from "@/platforms/pinduoduo-drama/episodes";

const stages: Record<string, string> = {
  queued: "待下载",
  downloaded: "待剪辑",
  ready: "待交接",
  pending_upload: "已交接",
  uploading: "上传中",
  upload_failed: "上传失败",
  sending: "提交待核",
  accepted: "已补传",
  review: "审核中",
  approved: "已过审",
  replacing: "替换待核",
  replaced: "已替换",
  rebuilt: "已重建",
  rejected: "未通过",
};
const keyOf = (d: RepairDrama) => [d.accountKey, d.uid, d.topic].join("/");
function Stage({ value }: { value: string }) {
  const failed = ["upload_failed", "rejected", "sending", "replacing"].includes(value);
  return (
    <Badge
      variant={failed ? "destructive" : "outline"}
      className={
        value === "replaced" || value === "rebuilt"
          ? "border-[#218358]/30 bg-[#218358]/10 text-[#18794e] dark:text-[#71d3a4]"
          : value === "queued"
            ? "text-muted-foreground"
            : failed
              ? ""
              : "border-primary/20 bg-primary/5 text-primary"
      }
    >
      {stages[value] ?? value}
    </Badge>
  );
}
const compactTable =
  "table-fixed [--table-row-height:34px] [--table-header-height:34px] [&_td]:py-1";
const stagePriority = [
  "upload_failed",
  "rejected",
  "sending",
  "replacing",
  "uploading",
  "queued",
  "downloaded",
  "ready",
  "pending_upload",
  "review",
  "accepted",
  "approved",
  "replaced",
  "rebuilt",
];

function DramaStage({ episodes, filter }: { episodes: RepairEpisode[]; filter: string }) {
  const counts = new Map<string, number>();
  for (const { stage } of episodes) {
    if (stage) counts.set(stage, (counts.get(stage) ?? 0) + 1);
  }
  const primary = counts.has(filter) ? filter : stagePriority.find((stage) => counts.has(stage));
  if (!primary) return <>—</>;
  if (counts.size === 1) return <Stage value={primary} />;
  return (
    <Tooltip>
      <TooltipTrigger render={<span tabIndex={0} className="inline-flex items-center gap-1.5" />}>
        <Stage value={primary} />
        <span className="text-muted-foreground tabular-nums">+{counts.size - 1}</span>
      </TooltipTrigger>
      <TooltipContent className="flex-col items-start">
        {Array.from(counts, ([stage, count]) => (
          <span key={stage}>
            {stages[stage] ?? stage} · {count} 集
          </span>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

function BatchStatus({ drama }: { drama: RepairDrama }) {
  const { batch, episodes } = drama;
  const rebuild = drama.mode === "rebuild";
  if (!batch?.total) return null;
  if (batch.hold)
    return (
      <span className="text-xs text-destructive" role="status">
        {batch.hold}
      </span>
    );
  const submitting = episodes.some((ep) => ep.stage === "sending");
  const uploading = episodes.some((ep) => ep.stage === "uploading");
  if (rebuild && drama.rebuild) return null;
  if (submitting || uploading)
    return (
      <span className="text-xs text-muted-foreground" role="status">
        {submitting
          ? "正在核对发布回执，核对前不会重复补传"
          : rebuild
            ? "正在核对重建任务"
            : "正在批量补传 " + batch.handedOff + " 集"}
      </span>
    );
  const failed = episodes.some(
    (ep) =>
      ep.stage === "upload_failed" ||
      ep.stage === "rejected" ||
      ep.stage === "replacing" ||
      (ep.stage === "queued" && ep.note),
  );
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs" role="status">
      <span className="shrink-0 tabular-nums">
        本批已交接 {batch.handedOff} / {batch.total} 集
      </span>
      <span className="min-w-0 text-muted-foreground">
        {batch.ready ? (
          rebuild ? (
            "已交接齐，等待核对整剧素材"
          ) : (
            "已交接齐，等待后台核对并批量补传"
          )
        ) : (
          <OverflowText>
            {(failed ? "整剧暂停" : rebuild ? "全部交接后整剧重建" : "全部交接后统一补传") +
              "，还需处理第 " +
              batch.waiting.join("、") +
              " 集"}
          </OverflowText>
        )}
      </span>
    </div>
  );
}

const pageSize = 50;

export function PinduoduoRepairPage() {
  const active = useWorkspacePageActive();
  const [rows, setRows] = useState<RepairDrama[]>([]);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [selected, select] = useState("");
  const [deleting, setDeleting] = useState<RepairDrama>();
  const [check, setCheck] = useState<RepairWorkCheck>();
  const [busy, setBusy] = useState("");
  const [plan, setPlan] = useState<{ ep: RepairEpisode; choose: boolean; text: string }>();
  const [checkedStatuses, setCheckedStatuses] = useState<Record<string, number>>({});
  const [guide, setGuide] = useState(false);
  const [confirm, setConfirm] = useState<{
    ep: RepairEpisode;
    protocol?: RepairReview["protocol"];
  }>();
  const loadId = useRef(0);
  const load = useCallback(async () => {
    const id = ++loadId.current;
    try {
      const result = await api.history();
      if (id !== loadId.current) return;
      setRows(result.rows);
      setError("");
    } catch (e) {
      if (id === loadId.current) setError(String(e));
    } finally {
      if (id === loadId.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 10000);
    return () => window.clearInterval(timer);
  }, [active, load]);
  const current = rows.find((d) => keyOf(d) === selected);
  const deleteTarget = deleting && rows.find((d) => keyOf(d) === keyOf(deleting));
  const deleteWarning =
    deleting &&
    (deleteTarget?.revision !== deleting.revision
      ? "任务已变化，请关闭后重新确认"
      : deleteTarget?.deleteBlocked);
  const auditStatus = current?.rebuild
    ? 2
    : (check?.auditStatus ??
      (current ? (checkedStatuses[keyOf(current)] ?? current.auditStatus) : undefined));
  const rebuilding = auditStatus === 2 || !!current?.rebuild;
  const locked =
    !!current?.rebuild && !["downloading", "checking", "prepared"].includes(current.rebuild.phase);
  const extra =
    check?.issues.filter(
      (ep) => !current?.episodes.some((old) => old.feedId === ep.feedId || old.newId === ep.feedId),
    ) ?? [];
  const canReuse =
    check?.auditStatus === 2 &&
    !check.rebuildBlocked &&
    !current?.rebuild &&
    !extra.length &&
    !check.unresolved.length &&
    !check.previouslyApproved.length &&
    !check.mismatches.length &&
    !check.duplicates.length &&
    current?.episodes.every(
      (ep) => ep.stage === "approved" && !!ep.sha && !!ep.newId && !!ep.declaration,
    );
  const checkedEpisodes = (current?.episodes ?? [])
    .map((ep) => {
      const work = check?.episodes.find((item) => item.feedId === ep.feedId);
      const unknown =
        check &&
        [...check.unresolved, ...check.previouslyApproved].find(
          (item) => item.feedId === ep.feedId,
        );
      const changed = work && work.position !== ep.position;
      const warning = unknown
        ? unknown.reason
        : changed
          ? "旧记录为第 " + ep.position + " 集，请核实后处理"
          : "";
      return {
        ...ep,
        displayPosition: unknown ? undefined : (work?.position ?? ep.position),
        desc: work?.desc || ep.desc,
        warning,
        note: [warning, ep.note].filter(Boolean).join("，"),
      };
    })
    .sort((a, b) => (a.displayPosition ?? Infinity) - (b.displayPosition ?? Infinity));
  const showNotes = checkedEpisodes.some((ep) => ep.note);
  const downloadable = checkedEpisodes.filter((ep) => ep.stage === "queued" && !ep.warning);
  const visible = rows.filter(
    (d) =>
      [d.title, d.topic, d.accountName, d.uid]
        .join(" ")
        .toLowerCase()
        .includes(search.trim().toLowerCase()) &&
      (filter === "all" || d.episodes.some((e) => e.stage === filter)),
  );
  const episodes = rows.flatMap((d) => d.episodes);
  const currentPage = Math.min(page, Math.max(1, Math.ceil(visible.length / pageSize)));
  const run = async (label: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      await load();
      setBusy("");
    }
  };
  const review = async (d: RepairDrama, ep: RepairEpisode) => {
    const result = await api.episode("review", d, ep);
    if (result?.protocol) setConfirm({ ep, protocol: result.protocol });
    else if (result) toast.info(result.note || stages[result.stage] || result.stage);
  };
  return (
    <main className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background font-workspace text-sm [&_[data-slot=button]]:text-xs">
      <WorkspaceActions label="改剧操作">
        <Button
          variant="outline"
          title="刷新"
          size="sm"
          disabled={!!busy}
          onClick={() => void run("刷新中", load)}
        >
          <RefreshIcon className={busy === "刷新中" ? "animate-spin" : ""} />
          <span className="max-[1040px]:sr-only">刷新</span>
        </Button>
        <Button
          variant="outline"
          title="改剧目录"
          size="sm"
          onClick={() => void api.open().catch((e) => toast.error(String(e)))}
        >
          <FolderOpenIcon />
          <span className="max-[1040px]:sr-only">改剧目录</span>
        </Button>
        <RepairAccounts />
        <Button size="sm" onClick={() => setGuide(true)}>
          <McpIcon className="size-4" />用 AI 改剧
        </Button>
      </WorkspaceActions>
      <header className="shrink-0 border-b px-4 py-2">
        <FilterToolbar label="改剧筛选">
          <FilterSearchField
            label="搜索改剧任务"
            placeholder="搜索剧名、剧 ID 或账号"
            value={search}
            onChange={(value) => {
              setPage(1);
              setSearch(value);
            }}
          />
          <ListFilterSelect
            group={{
              key: "stage",
              label: "处理状态",
              value: filter,
              defaultValue: "all",
              options: [
                { value: "all", label: "全部" },
                ...Object.entries(stages).map(([value, label]) => ({ value, label })),
              ],
              onChange: (value) => {
                setPage(1);
                setFilter(value);
              },
            }}
          />
          <div className="ml-auto flex flex-wrap gap-4 text-xs tabular-nums text-muted-foreground">
            <span>
              共 {rows.length} 部，{episodes.length} 集
            </span>
            {[
              "pending_upload",
              "uploading",
              "upload_failed",
              "approved",
              "replaced",
              ...(rows.some((d) => d.rebuild) ? ["rebuilt"] : []),
            ].map((stage) => (
              <span key={stage}>
                {stages[stage]}{" "}
                <strong className="ml-1 font-medium text-foreground">
                  {episodes.filter((e) => e.stage === stage).length}
                </strong>{" "}
                集
              </span>
            ))}
          </div>
        </FilterToolbar>
      </header>
      <section className="min-h-0 flex-1 overflow-auto">
        {error ? (
          <StateView
            className="h-full"
            variant="error"
            title="无法读取改剧任务"
            description={error}
            action={
              <Button size="sm" variant="outline" onClick={() => void load()}>
                重试
              </Button>
            }
          />
        ) : loading ? (
          <StateView className="h-full" variant="loading" title="正在读取改剧任务" />
        ) : visible.length ? (
          <Table
            stickyActions
            containerClassName="h-full overscroll-contain"
            aria-label="改剧剧目列表"
            className={`${compactTable} min-w-[1092px]`}
          >
            <TableHeader>
              <TableRow>
                <TableHead>剧名</TableHead>
                <TableHead className="w-28">剧 ID</TableHead>
                <TableHead className="w-28 @min-[1080px]:w-36">账号</TableHead>
                <TableHead className="w-28 @min-[1080px]:w-40">改剧集号</TableHead>
                <TableHead className="w-[84px]">原剧审核</TableHead>
                <TableHead className="w-[78px]">处理方式</TableHead>
                <TableHead className="w-20 text-right">改剧集数</TableHead>
                <TableHead className="w-16 text-right">已完成</TableHead>
                <TableHead className="w-32 pl-4">处理状态</TableHead>
                <TableHead className="w-28">最近更新</TableHead>
                <TableHead className="w-[104px] text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((d) => {
                const done = d.episodes.filter(
                  (e) => e.stage === "replaced" || e.stage === "rebuilt",
                ).length;
                const status = d.rebuild ? 2 : (checkedStatuses[keyOf(d)] ?? d.auditStatus);
                return (
                  <TableRow
                    key={keyOf(d)}
                    className="cursor-pointer"
                    onClick={() => select(keyOf(d))}
                  >
                    <TableCell className="truncate font-medium">{d.title}</TableCell>
                    <TableCell className="select-text truncate tabular-nums text-muted-foreground">
                      {d.topic}
                    </TableCell>
                    <TableCell className="max-w-0 truncate text-muted-foreground">
                      {d.accountName || d.uid}
                    </TableCell>
                    <TableCell className="max-w-0 truncate tabular-nums">
                      {d.episodes.map((e) => e.position).join("、")}
                    </TableCell>
                    <TableCell
                      className={status === 2 ? "text-destructive" : "text-muted-foreground"}
                    >
                      {auditLabel(status)}
                    </TableCell>
                    <TableCell>
                      {status === 2
                        ? "整剧重建"
                        : auditLabel(status) === "待核对"
                          ? "—"
                          : "批量补传"}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{d.episodes.length}</TableCell>
                    <TableCell className="text-right tabular-nums">{done}</TableCell>
                    <TableCell className="pl-4">
                      {d.rebuild ? (
                        <OverflowText>{rebuildLabel(d)}</OverflowText>
                      ) : (
                        <DramaStage episodes={d.episodes} filter={filter} />
                      )}
                    </TableCell>
                    <TableCell className="text-muted-foreground tabular-nums">
                      {new Date(d.updatedAt!).toLocaleString("zh-CN", {
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: false,
                      })}
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          size="xs"
                          variant="outline"
                          aria-label={"查看" + d.title + "的改剧详情"}
                        >
                          详情
                        </Button>
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span className="inline-flex" onClick={(e) => e.stopPropagation()} />
                            }
                          >
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                              disabled={!!busy || !!d.deleteBlocked}
                              aria-label={"删除任务《" + d.title + "》"}
                              onClick={() => setDeleting(d)}
                            >
                              <TrashIcon className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{d.deleteBlocked || "删除任务"}</TooltipContent>
                        </Tooltip>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        ) : rows.length ? (
          <StateView
            className="h-full"
            variant="search"
            title="没有匹配的改剧任务"
            action={
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSearch("");
                  setFilter("all");
                  setPage(1);
                }}
              >
                清除筛选
              </Button>
            }
          />
        ) : (
          <StateView
            className="h-full"
            variant="video"
            title="还没有改剧任务"
            description="在 Codex 等已连接 MCP 的 AI 中排查问题剧，或批量指定剧名。"
            action={
              <Button variant="outline" size="sm" onClick={() => setGuide(true)}>
                生成改剧指令
              </Button>
            }
          />
        )}
      </section>
      {!!visible.length && !error && (
        <footer className="flex shrink-0 items-center justify-end gap-3 border-t py-3 pl-3 pr-16 text-xs">
          <Button
            size="xs"
            variant="outline"
            disabled={currentPage === 1}
            onClick={() => setPage(currentPage - 1)}
          >
            上一页
          </Button>
          <span>
            第 {currentPage} 页，共 {visible.length} 部
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={currentPage * pageSize >= visible.length}
            onClick={() => setPage(currentPage + 1)}
          >
            下一页
          </Button>
        </footer>
      )}
      <RepairGuide open={guide} onOpenChange={setGuide} />
      <AlertDialog
        open={!!deleting}
        onOpenChange={(open) => {
          if (!open && !busy) setDeleting(undefined);
        }}
      >
        {deleting && (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除改剧任务？</AlertDialogTitle>
              <AlertDialogDescription>
                《{deleting.title}》 · {deleting.accountName || deleting.uid} · 涉及{" "}
                {deleting.episodes.length} 集
              </AlertDialogDescription>
            </AlertDialogHeader>
            <p className="text-sm">
              此任务将从列表和后台队列中移除。原片、成片和修改方案仍保存在本地，拼多多上的剧和视频不受影响。
            </p>
            {deleteWarning && (
              <p role="alert" className="text-sm text-destructive">
                {deleteWarning}
              </p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={!!busy}>取消</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={!!busy || !!deleteWarning}
                onClick={() =>
                  void run("正在删除任务", async () => {
                    await api.deleteTask(deleting);
                    const key = keyOf(deleting);
                    setDeleting(undefined);
                    setRows((old) => old.filter((row) => keyOf(row) !== key));
                    setCheckedStatuses((old) => {
                      const next = { ...old };
                      delete next[key];
                      return next;
                    });
                    toast.success("任务已删除，本地文件已保留");
                  })
                }
              >
                {busy ? "删除中…" : "删除任务"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>

      <Dialog
        open={!!current}
        onOpenChange={(v) => {
          if (!v && !busy) {
            select("");
            setCheck(undefined);
            setPlan(undefined);
            setConfirm(undefined);
          }
        }}
      >
        {current && (
          <DialogContent className="flex max-h-[88vh] flex-col gap-3 overflow-hidden sm:max-w-[min(1376px,calc(100vw-2rem))]">
            <div className="flex shrink-0 flex-wrap items-center gap-3 pr-8">
              <div className="min-w-0 flex-1 space-y-1">
                <DialogTitle className="break-words">{current.title}</DialogTitle>
                <DialogDescription className="text-xs">
                  {current.accountName} · 全 {check?.count ?? current.count} 集 · 改剧{" "}
                  {current.episodes.length} 集 · 原剧{auditLabel(auditStatus)}
                </DialogDescription>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={!!busy || locked}
                onClick={() =>
                  void run("正在按作品名称核对集号", async () => {
                    const fresh = await api.checkWorks(current);
                    setCheck(fresh);
                    if (fresh.auditStatus !== undefined)
                      setCheckedStatuses((prev) => ({
                        ...prev,
                        [keyOf(current)]: fresh.auditStatus!,
                      }));
                  })
                }
              >
                <RefreshIcon />
                核对作品
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void api.open(current).catch((e) => toast.error(String(e)))}
              >
                <FolderOpenIcon />
                打开剧目目录
              </Button>
              {!locked && downloadable.length > 0 && (
                <Button
                  disabled={!!busy}
                  size="sm"
                  onClick={() =>
                    void run("正在下载原片", () =>
                      api.download(
                        current,
                        downloadable.map((e) => e.position),
                      ),
                    )
                  }
                >
                  <DownloadIcon />
                  下载待处理原片
                </Button>
              )}
            </div>
            {rebuilding && <RebuildStatus drama={current} />}
            <BatchStatus drama={{ ...current, mode: rebuilding ? "rebuild" : current.mode }} />
            {check && (
              <div className="flex flex-wrap items-center gap-2 text-xs" role="status">
                <span className="text-muted-foreground">
                  已核对作品 · {check.issues.length} 集有问题
                </span>
                {check.rebuildBlocked && (
                  <span className="text-destructive">{check.rebuildBlocked}</span>
                )}
                {canReuse && (
                  <ReuseApprovedDialog
                    drama={current}
                    busy={!!busy}
                    submit={() =>
                      void run("核对成片版本并交接", async () => {
                        await api.queueRebuild(current);
                        setCheck(undefined);
                        toast.success("已交给后台进行整剧重建");
                      })
                    }
                  />
                )}
                {!!check.mismatches.length && (
                  <span className="text-destructive">{check.mismatches.length} 集与旧记录不符</span>
                )}
                {!!check.duplicates.length && <span>重号 {check.duplicates.join("、")}</span>}
                {!!check.unresolved.length && (
                  <span className="text-destructive">
                    {check.unresolved.length} 条待核对，暂停整剧上传
                  </span>
                )}
                {!!check.previouslyApproved.length && (
                  <span>{check.previouslyApproved.length} 条缺标题，原 ID 已过审</span>
                )}
                {!locked && extra.length > 0 && (
                  <>
                    <span>缺第 {extra.map((ep) => ep.position).join("、")} 集</span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!!busy}
                      onClick={() =>
                        void run("正在补齐问题集", async () => {
                          const result = await api.addIssues(current);
                          toast.success("已添加 " + result.added.length + " 集，可下载原片");
                        })
                      }
                    >
                      补齐任务
                    </Button>
                  </>
                )}
                {!!check.unresolved.length && (
                  <div className="max-h-20 w-full select-text overflow-y-auto text-muted-foreground">
                    {check.unresolved.map((item) => (
                      <div key={item.feedId}>
                        {item.desc || "缺少作品名称"} · 原视频 {item.feedId} · {item.reason}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {busy && (
              <span className="text-xs text-muted-foreground" role="status">
                {busy}
              </span>
            )}
            <Table
              aria-label="改剧视频列表"
              stickyActions
              containerClassName="shrink overscroll-contain rounded-lg border"
              className={`${compactTable} [&_td]:px-2 [&_th]:px-2 ${showNotes ? "min-w-[1100px]" : "min-w-[1004px]"}`}
            >
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[74px]">集号</TableHead>
                  <TableHead className="w-32 @min-[1200px]:w-44">作品名称</TableHead>
                  <TableHead className="w-[90px]">处理状态</TableHead>
                  <TableHead className="w-32 @min-[1200px]:w-40">问题原因</TableHead>
                  <TableHead className="min-w-44">修改方案</TableHead>
                  {showNotes && <TableHead className="w-24 @min-[1200px]:w-36">备注</TableHead>}
                  <TableHead className="w-32 @min-[1200px]:w-40">原视频 ID</TableHead>
                  <TableHead className="w-32 @min-[1200px]:w-40">
                    {current.rebuild?.phase === "done" ? "新剧视频 ID" : "补传视频 ID"}
                  </TableHead>
                  <TableHead className="w-[168px] text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {checkedEpisodes.map((ep) => (
                  <TableRow key={ep.feedId}>
                    <TableCell className="font-medium tabular-nums" title={ep.desc}>
                      {ep.displayPosition ? "第 " + ep.displayPosition + " 集" : "待核"}
                    </TableCell>
                    <TableCell className="select-text">
                      {ep.desc ? <OverflowText>{ep.desc}</OverflowText> : "—"}
                    </TableCell>
                    <TableCell>
                      <Stage value={ep.stage!} />
                    </TableCell>
                    <TableCell className="select-text text-muted-foreground">
                      <OverflowText>{ep.reason || "用户指定"}</OverflowText>
                    </TableCell>
                    <TableCell className="select-text overflow-hidden">
                      {ep.sha ? (
                        <button
                          type="button"
                          className="block w-full cursor-pointer truncate text-left text-primary underline decoration-muted-foreground/40 decoration-dotted underline-offset-4 hover:decoration-solid focus-visible:decoration-solid"
                          aria-label={
                            "第 " +
                            ep.position +
                            " 集" +
                            (ep.editPlan
                              ? "查看修改方案"
                              : ep.editEvidence
                                ? "文件比对与补录"
                                : "补录方案")
                          }
                          title={ep.editPlan || ep.editEvidence || "补录修改方案"}
                          onClick={() => setPlan({ ep, choose: false, text: ep.editPlan ?? "" })}
                        >
                          {ep.editPlan ||
                            (ep.editEvidence ? "文件比对 · " + ep.editEvidence : "补录方案")}
                        </button>
                      ) : (
                        <OverflowText className="text-muted-foreground">
                          {ep.editPlan || "待剪辑"}
                        </OverflowText>
                      )}
                    </TableCell>
                    {showNotes && (
                      <TableCell className="select-text text-muted-foreground">
                        {ep.note ? <OverflowText>{ep.note}</OverflowText> : "—"}
                      </TableCell>
                    )}
                    <TableCell className="select-text font-mono text-[11px] tabular-nums text-muted-foreground">
                      <OverflowText dir="rtl" className="text-left">
                        {ep.feedId}
                      </OverflowText>
                    </TableCell>
                    <TableCell className="select-text font-mono text-[11px] tabular-nums text-muted-foreground">
                      <OverflowText dir="rtl" className="text-left">
                        {ep.newId || "—"}
                      </OverflowText>
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-1.5 empty:after:text-muted-foreground empty:after:content-['—']">
                        {ep.warning ? (
                          <span className="text-xs text-destructive">需核对原视频</span>
                        ) : (
                          <>
                            {!locked &&
                              ["queued", "downloaded", "rejected"].includes(ep.stage!) && (
                                <Button
                                  disabled={!!busy}
                                  size="sm"
                                  variant="outline"
                                  onClick={() =>
                                    void run("正在下载原片", () =>
                                      api.download(current, [ep.position]),
                                    )
                                  }
                                >
                                  下载原片
                                </Button>
                              )}
                            {!locked &&
                              [
                                "queued",
                                "downloaded",
                                "ready",
                                "rejected",
                                "upload_failed",
                              ].includes(ep.stage!) && (
                                <Button
                                  disabled={!!busy}
                                  variant="outline"
                                  size="sm"
                                  onClick={() => setPlan({ ep, choose: true, text: "" })}
                                >
                                  选择成片
                                </Button>
                              )}
                            {(ep.stage === "ready" || ep.stage === "upload_failed") && (
                              <Button
                                disabled={!!busy || !!check?.rebuildBlocked}
                                size="sm"
                                onClick={() =>
                                  ep.stage === "ready" && !ep.editPlan
                                    ? setPlan({ ep, choose: false, text: "" })
                                    : setConfirm({ ep })
                                }
                              >
                                {ep.stage === "upload_failed"
                                  ? rebuilding
                                    ? "重试重建"
                                    : "重试本批"
                                  : ep.editPlan
                                    ? "交接成片"
                                    : "补录方案"}
                              </Button>
                            )}
                            {!rebuilding &&
                              ["accepted", "review", "approved"].includes(ep.stage!) && (
                                <Button
                                  disabled={!!busy}
                                  size="sm"
                                  onClick={() =>
                                    void run("正在复查审核", () => review(current, ep))
                                  }
                                >
                                  {ep.stage === "approved" ? "核对替换" : "查询审核"}
                                </Button>
                              )}
                          </>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </DialogContent>
        )}
      </Dialog>
      <Dialog
        open={!!plan}
        onOpenChange={(v) => {
          if (!v && !busy) setPlan(undefined);
        }}
      >
        {plan && current && (
          <DialogContent className="max-h-[88vh] overflow-auto sm:max-w-xl">
            <DialogTitle>
              {plan.choose ? "选择成片" : plan.ep.editPlan ? "修改方案" : "补录修改方案"}
            </DialogTitle>
            <DialogDescription>
              《{current.title}》第 {plan.ep.position} 集 · {plan.ep.reason || "用户指定"}
            </DialogDescription>
            {!plan.choose && plan.ep.editEvidence && (
              <div className="space-y-1 rounded-md bg-muted/50 p-3 text-xs">
                <p className="font-medium">历史文件比对</p>
                <p className="max-h-44 select-text overflow-auto whitespace-pre-wrap leading-5">
                  {plan.ep.editEvidence}
                </p>
                <p className="text-muted-foreground">仅供核对，原修改原因未记录。</p>
              </div>
            )}
            <div className="space-y-2">
              <label htmlFor="pdd-edit-plan" className="text-sm font-medium">
                修改方案
              </label>
              <Textarea
                id="pdd-edit-plan"
                maxLength={2000}
                className="min-h-32 resize-y"
                value={plan.text}
                placeholder="记录原片时间段、改动内容、原因和变速处理等"
                onChange={(event) => setPlan({ ...plan, text: event.currentTarget.value })}
              />
              <p className="text-xs text-muted-foreground">
                {plan.choose
                  ? "请填写这版成片的实际改动，再选择视频进行验收。"
                  : "仅更新当前成片的记录，不会重新剪辑或上传。"}{" "}
                {plan.text.length} / 2000
              </p>
            </div>
            <DialogFooter>
              <Button variant="outline" disabled={!!busy} onClick={() => setPlan(undefined)}>
                取消
              </Button>
              <Button
                disabled={
                  !!busy ||
                  !plan.text.trim() ||
                  (!plan.choose && plan.text.trim() === plan.ep.editPlan)
                }
                onClick={() =>
                  void run(plan.choose ? "正在验收成片" : "正在保存方案", async () => {
                    const result = await api.editPlan(
                      plan.choose ? "choose" : "record_plan",
                      current,
                      plan.ep,
                      plan.text.trim(),
                    );
                    if (!result) return;
                    setPlan(undefined);
                    toast.success(plan.choose ? "成片已验收，方案已保存" : "修改方案已保存");
                  })
                }
              >
                {plan.choose ? "选择成片并验收" : "保存方案"}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
      <Dialog
        open={!!confirm}
        onOpenChange={(v) => {
          if (!v) setConfirm(undefined);
        }}
      >
        {confirm && current && (
          <DialogContent>
            <DialogTitle>
              {confirm.protocol
                ? confirm.ep.unbound
                  ? "确认补入缺集"
                  : "确认替换原集"
                : confirm.ep.stage === "upload_failed"
                  ? rebuilding
                    ? "重试整剧重建"
                    : "重试本批补传"
                  : rebuilding
                    ? "确认交接成片并授权整剧重建"
                    : "确认交接成片"}
            </DialogTitle>
            <DialogDescription>
              《{current.title}》第 {confirm.ep.position} 集，{current.accountName}
            </DialogDescription>
            {confirm.ep.editPlan && (
              <div className="space-y-1 rounded-md bg-muted/50 p-3">
                <p className="text-xs text-muted-foreground">修改方案</p>
                <p className="max-h-36 select-text overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {confirm.ep.editPlan}
                </p>
              </div>
            )}
            {confirm.protocol ? (
              <div className="space-y-2 text-sm">
                <p>
                  {confirm.ep.unbound
                    ? "原视频未出现在短剧中。确认缺集位置后，将已过审视频 " +
                      confirm.ep.newId +
                      " 插入该位置，保留相邻集。"
                    : "将原视频 " +
                      confirm.ep.feedId +
                      " 替换为已通过审核的 " +
                      confirm.ep.newId +
                      "，保留其他集的顺序。"}
                </p>
                {confirm.protocol.items.map((item) => (
                  <a
                    key={item.protocolId}
                    className="block underline"
                    href={item.contentUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {item.protocolName}
                  </a>
                ))}
              </div>
            ) : (
              <p className="text-sm">
                {rebuilding
                  ? locked
                    ? "软件将先核对删除、创建和发布进度，避免重复操作。"
                    : "本剧审核失败。全部交接后，软件会下载全集，按集号换入成片，并检查账号、封面和视频。"
                  : confirm.ep.stage === "upload_failed"
                    ? "本批失败的成片将一起重新进入队列，沿用各集原声明。"
                    : "本集交接后，软件会等本剧所有问题集全部交接再批量补传。"}
                {rebuilding && !locked && (
                  <strong className="my-2 block font-medium text-destructive">
                    核对通过后将删除拼多多上的原剧，再上传全集、创建新剧并绑定。原剧删除后无法恢复。
                  </strong>
                )}
                有一集失败或未完成，整剧暂停。请确认已复看成片，且本集内容声明（
                {confirm.ep.declaration && confirm.ep.declaration !== 1
                  ? "沿用原声明 " + confirm.ep.declaration
                  : "AI 生成"}
                ）与视频相符。{!rebuilding && "审核通过后可单独替换原集。"}
              </p>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirm(undefined)}>
                取消
              </Button>
              <Button
                variant={!confirm.protocol && rebuilding && !locked ? "destructive" : "default"}
                disabled={!!busy || (!confirm.protocol && !!check?.rebuildBlocked)}
                onClick={() => {
                  setConfirm(undefined);
                  void run(confirm.protocol ? "正在替换并核对集序" : "正在加入上传队列", () =>
                    api.episode(
                      confirm.protocol
                        ? "replace"
                        : confirm.ep.stage === "upload_failed"
                          ? "retry"
                          : "upload",
                      current,
                      confirm.ep,
                      confirm.protocol,
                      rebuilding,
                    ),
                  );
                }}
              >
                {confirm.protocol
                  ? confirm.ep.unbound
                    ? "同意协议并补入"
                    : "同意协议并替换"
                  : rebuilding && !locked
                    ? "授权删除原剧并重建"
                    : confirm.ep.stage === "upload_failed"
                      ? rebuilding
                        ? "重试重建"
                        : "重试本批"
                      : "确认交接"}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </main>
  );
}
