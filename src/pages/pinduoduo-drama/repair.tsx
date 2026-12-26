import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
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
import { useNavigate } from "react-router-dom";
import { RebuildStatus, ReuseApprovedDialog } from "./repair-progress";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { FilterSearchField, FilterToolbar } from "@/components/filter-controls";
import { ListFilterMenu } from "@/components/list-filter-menu";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { StatusTag, type StatusTone } from "@/components/ui/status-tag";
import { StateView } from "@/components/ui/state-view";
import { OverflowText } from "@/components/ui/overflow-text";
import { FileTerminalIcon, FolderOpenIcon, RefreshIcon, DownloadIcon, TrashIcon, MoreHorizontalIcon } from "@/components/ui/solar-icons";
import { RepairGuide } from "./repair-guide";
import { RepairAccounts } from "./repair-accounts";
import { RepairBrowserButton } from "./repair-browser";
import { RepairCleanupButton } from "./repair-cleanup";
import { McpIcon } from "@/components/mcp-icon";
import { toast } from "@/components/ui/notifications";
import { WorkspaceActions, useWorkspacePageActive } from "@/components/workspace-toolbar";
import {
  auditLabel,
  rebuildLabel,
  repairIssue,
  repairFailure,
  episodeRanges,
  episodesService as api,
  type RepairDrama,
  type RepairEpisode,
  type RepairReview,
  type RepairWorkCheck,
  type RepairWorkerState,
} from "@/platforms/pinduoduo-drama/episodes";

const stages: Record<string, string> = {
  queued: "待下载",
  downloaded: "待剪辑",
  ready: "已验收",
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
function rebuildBlocker(ep: RepairEpisode) {
  if (ep.versionConflict) return "请复看并验收新版成片";
  if (ep.stage === "approved" && ep.newId && ep.sha && ep.declaration) return "";
  if (ep.stage === "ready" || ep.stage === "pending_upload") {
    if (!ep.sha || ep.newId) return "请核对验收版本和回执";
    if (!ep.editPlan?.trim() || ep.editPlanSha !== ep.sha) return "请补录本版修改方案";
    if (ep.stage === "pending_upload" && !ep.declaration) return "缺少内容声明";
    return "";
  }
  if (ep.stage === "rejected") return "请重新剪辑并验收";
  if (ep.stage === "downloaded") return "请选择成片并验收";
  if (ep.stage === "review" || ep.stage === "accepted") return "等待平台审核，后台会自动复查";
  return ep.note || stages[ep.stage ?? ""] || "请核对任务状态";
}
function canPrepare(d: RepairDrama, failed: boolean) {
  return d.coverRepair?.stage !== "title_rejected" && !d.rebuild && d.episodes.some(ep => ep.stage === "approved" ||
    (failed && (["ready", "accepted", "review"].includes(ep.stage ?? "") ||
      (ep.stage === "pending_upload" && !ep.allowRebuild))));
}
const stageTones: Record<string, StatusTone> = {
  queued: "waiting", downloaded: "waiting", ready: "success", pending_upload: "success",
  uploading: "active", upload_failed: "error", sending: "waiting", accepted: "success",
  review: "active", approved: "success", replacing: "waiting", replaced: "success",
  rebuilt: "success", rejected: "error",
};

function Stage({ value }: { value: string }) {
  return <StatusTag tone={stageTones[value] ?? "neutral"}>{stages[value] ?? value}</StatusTag>;
}

function RebuildTag({ drama }: { drama: RepairDrama }) {
  const label = rebuildLabel(drama);
  const tone = drama.rebuild?.phase === "done" ? "success" : label === "重建失败" ? "error"
    : drama.recoveryState === "editing" || label.endsWith("待核对") ? "waiting" : "active";
  return <StatusTag tone={tone}>{label}</StatusTag>;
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

function DramaStage({ episodes, filter }: { episodes: RepairEpisode[]; filter: string[] }) {
  if (episodes.some(ep => ep.stage === "approved" && ep.unbound && /^(已从网盘补传|网盘补传第)/.test(ep.note ?? "")))
    return <StatusTag tone="waiting">缺集待过审</StatusTag>;
  const counts = new Map<string, number>();
  for (const { stage } of episodes) {
    if (stage) counts.set(stage, (counts.get(stage) ?? 0) + 1);
  }
  const primary = filter.find(stage => counts.has(stage)) ?? stagePriority.find((stage) => counts.has(stage));
  if (!primary) return <></>;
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
        本批已就绪 {batch.handedOff} / {batch.total} 集
      </span>
      <span className="min-w-0 text-muted-foreground">
        {batch.ready ? (
          rebuild ? (
            "已交接齐，等待核对整剧素材"
          ) : (
            "成片已齐，等待后台核对并自动批量上传"
          )
        ) : (
          <OverflowText>
            {(failed ? "处理失败" : rebuild ? "全部交接后整剧重建" : "本剧处理完成后批量上传") +
              "，待处理第 " +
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
  const navigate = useNavigate();
  const [rows, setRows] = useState<RepairDrama[]>([]);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [worker, setWorker] = useState<RepairWorkerState>();
  const workerRequest = useRef(0);
  const serviceDisabled = !worker?.running;
  const [selected, select] = useState("");
  const [deleting, setDeleting] = useState<RepairDrama>();
  const [check, setCheck] = useState<RepairWorkCheck>();
  const [busy, setBusy] = useState("");
  const [plan, setPlan] = useState<{ ep: RepairEpisode; choose: boolean; text: string }>();
  const [checkedStatuses, setCheckedStatuses] = useState<Record<string, number>>({});
  const [guide, setGuide] = useState(false);
  const [rebuildConfirm, setRebuildConfirm] = useState(false);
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
    let disposed = false;
    let checking = false;
    const sync = async () => {
      if (checking || disposed) return;
      checking = true;
      const id = ++workerRequest.current;
      try {
        await Promise.all([
          load(),
          api.workerStatus().then(status => { if (!disposed && id === workerRequest.current) setWorker(status); }).catch(() => {
            if (!disposed && id === workerRequest.current) setWorker(undefined);
          }),
        ]);
      } finally { checking = false; }
    };
    void sync();
    const timer = window.setInterval(() => {
      if (!document.hidden) void sync();
    }, 10000);
    return () => { disposed = true; window.clearInterval(timer); };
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
    current && canPrepare(current, true) && current.episodes.every(ep => !rebuildBlocker(ep));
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
      (!filter.length || d.episodes.some((e) => e.stage && filter.includes(e.stage))),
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
    if (result?.protocol) {
      toast.info("本集已过审，后台会等本剧全部修改集过审后统一替换");
    } else if (result) toast.info(result.note || stages[result.stage] || result.stage);
  };
  const prepareAction = (d: RepairDrama) => {
    if (serviceDisabled) { toast.info("请先启动改剧服务"); return; }
    select(keyOf(d));
    setCheck(undefined);
    setRebuildConfirm(false);
    void run("正在核对全剧审核和集号", async () => {
      const fresh = await api.checkWorks(d);
      setCheck(fresh);
      if (fresh.auditStatus !== undefined)
        setCheckedStatuses((prev) => ({ ...prev, [keyOf(d)]: fresh.auditStatus! }));
      if (fresh.rebuildBlocked) throw Error(fresh.rebuildBlocked);
      if (
        fresh.unresolved.length ||
        fresh.previouslyApproved.length ||
        fresh.mismatches.length ||
        fresh.duplicates.length ||
        fresh.issues.some(
          (ep) => !d.episodes.some((old) => old.feedId === ep.feedId || old.newId === ep.feedId),
        )
      )
        throw Error("还有问题集或集号需要核对，请在详情中处理后重试");
      if (fresh.auditStatus === 2) {
        for (const ep of d.episodes) {
          if (ep.newId && (ep.stage === "accepted" || ep.stage === "review")) {
            setBusy(`正在复查第 ${ep.position} 集审核结果`);
            await api.episode("review", d, ep);
          }
        }
        const latest = (await api.history()).rows.find(row => keyOf(row) === keyOf(d));
        if (!latest || !canPrepare(latest, true)) throw Error("任务进度已变化，请查看最新状态");
        const blockers = latest.episodes.flatMap(ep => {
          const reason = rebuildBlocker(ep);
          return reason ? [`第 ${ep.position} 集：${reason}`] : [];
        });
        if (blockers.length) {
          toast.info(blockers.join("；"));
          return;
        }
        setRebuildConfirm(true);
        return;
      }
      const pending = d.episodes.filter((ep) => ep.stage !== "replaced");
      if (
        !pending.length ||
        pending.some(
          (ep) => !["accepted", "review", "approved"].includes(ep.stage ?? "") || !ep.newId,
        )
      )
        throw Error("请先完成全部问题集的补传，再一键替换");
      const members = pending.map((ep) => ({
        feedId: ep.feedId,
        position: ep.position,
        newId: ep.newId!,
      }));
      const result = await api.reviewBindings(d, members);
      if (!result.protocol || !result.order) {
        toast.info(
          result.results
            .filter((ep) => ep.stage !== "approved")
            .map((ep) => `第 ${ep.position} 集：${ep.note || stages[ep.stage] || ep.stage}`)
            .join("；") || "还有作品未通过审核",
        );
        return;
      }
      setBusy("正在批量替换并核对集序");
      await api.replaceBatch(d, members, result.protocol, result.order);
      toast.success("已替换并核对全部目标集");
    });
  };
  const retryRebuild = (d: RepairDrama) => {
    if (serviceDisabled) { toast.info("请先启动改剧服务"); return; }
    const failed = d.episodes.find((ep) => ep.stage === "upload_failed");
    if (!failed) return;
    void run("正在恢复整剧重建", async () => {
      if (d.rebuild?.phase === "creating") {
        toast.info((await api.recover(d)).note);
        return;
      }
      await api.episode("retry", d, failed, undefined, true);
      toast.success("已重新加入重建队列，将先核对已完成进度");
    });
  };
  return (
    <main className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background font-workspace text-sm [&_[data-slot=button]]:text-xs">
      <WorkspaceActions label="改剧操作">
        <span className="text-xs text-muted-foreground" role="status"
          title={worker?.busy && !worker.running ? "等待当前任务完成后停止" : undefined}>
          {!worker ? "状态待确认" : worker.running ? worker.retrying ? "检查失败，自动重试中" : "运行中" : worker.busy ? "停止中" : "未启动"}
          {worker?.running && worker.blockedAccounts > 0 && " · " + worker.blockedAccounts + " 个账号需检查登录"}
        </span>
        <Button
          variant={worker?.running ? "outline" : "default"}
          size="sm"
          className="min-w-14 text-xs"
          title={worker?.running ? "停止改剧服务" : "启动改剧服务，已有空剧任务会从网盘补传缺集，应用重启后在同一目录自动恢复"}
          disabled={!!busy || !worker || (!worker.running && worker.busy)}
          onClick={() => void run("切换改剧服务", async () => {
            const status = await (worker?.running ? api.stopWorker() : api.startWorker());
            ++workerRequest.current;
            setWorker(status);
          })}
        >
          {worker?.running ? "停止" : "启动"}
        </Button>
        <RepairAccounts />
        <RepairBrowserButton accountKey={worker?.accountKey} compact />
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button size="sm" variant="outline" className="text-xs" title="更多改剧操作" />}>
            <MoreHorizontalIcon />更多
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-36">
            <DropdownMenuItem disabled={!!busy} onClick={() => void run("刷新中", load)}>
              <RefreshIcon />刷新
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void api.open().catch((e) => toast.error(String(e)))}>
              <FolderOpenIcon />打开目录
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void navigate("/pinduoduo-drama/logs", { state: { logSource: "改剧" } })}>
              <FileTerminalIcon />实时日志
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setGuide(true)}>
              <McpIcon />AI 改剧
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </WorkspaceActions>
      <header className="shrink-0 border-b pl-2.5 pr-4 py-1.5">
        <FilterToolbar label="改剧筛选">
          <ListFilterMenu
            groups={[{
              key: "stage",
              label: "处理状态",
              values: filter,
              defaultValue: "all",
              options: [
                { value: "all", label: "全部" },
                ...Object.entries(stages).map(([value, label]) => ({ value, label })),
              ],
              onValuesChange: (value) => {
                setPage(1);
                setFilter(value);
              },
            }]}
          />
          <FilterSearchField
            label="搜索改剧任务"
            placeholder="搜索剧名、剧 ID 或账号"
            value={search}
            onChange={(value) => {
              setPage(1);
              setSearch(value);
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
            className={`${compactTable} min-w-[1440px]`}
          >
            <TableHeader>
              <TableRow>
                <TableHead className="w-40">剧名</TableHead>
                <TableHead className="w-28">原剧 ID</TableHead>
                <TableHead className="w-24">账号</TableHead>
                <TableHead className="w-24">剧目审核</TableHead>
                <TableHead className="w-20">处理方式</TableHead>
                <TableHead className="w-16 text-right">问题集数</TableHead>
                <TableHead className="w-16 text-right">已完成</TableHead>
                <TableHead className="w-36 pl-4">处理状态</TableHead>
                <TableHead>处理说明</TableHead>
                <TableHead>平台提示</TableHead>
                <TableHead className="w-28">最近更新</TableHead>
                <TableHead className="w-[184px] text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((d) => {
                const done = d.episodes.filter(
                  (e) => e.stage === "replaced" || e.stage === "rebuilt",
                ).length;
                const status = d.rebuild ? 2 : (checkedStatuses[keyOf(d)] ?? d.auditStatus);
                const titleRejected = d.coverRepair?.stage === "title_rejected";
                const completed = done === d.episodes.length;
                const liveAudit = completed ? d.dramaAuditStatus : status;
                return (
                  <TableRow
                    key={keyOf(d)}
                  >
                    <TableCell>
                      <OverflowText className="font-medium">{d.title}</OverflowText>
                    </TableCell>
                    <TableCell className="select-text tabular-nums text-muted-foreground">
                      <OverflowText>{d.topic}</OverflowText>
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      <OverflowText>{d.accountName}</OverflowText>
                    </TableCell>
                    <TableCell
                      title={completed ? d.dramaAuditNote || "持续监听整部剧的审核状态" : undefined}
                      className={liveAudit === 2 ? "text-destructive" : "text-muted-foreground"}
                    >
                      <StatusTag tone={liveAudit === 1 ? "success" : liveAudit === 2 ? "error" : liveAudit === 3 ? "active" : "waiting"}>
                        {auditLabel(liveAudit)}
                      </StatusTag>
                    </TableCell>
                    <TableCell>{status === 2 ? "整剧重建" : status === undefined ? "" : "批量补传"}</TableCell>
                    <TableCell className="text-right tabular-nums">{d.episodes.length}</TableCell>
                    <TableCell className="text-right tabular-nums">{done}</TableCell>
                    <TableCell className="pl-4">
                      {titleRejected ? <StatusTag tone="error">剧名需修改</StatusTag>
                        : d.activeAction === "repair_cover" ? <StatusTag tone="active">修复封面中</StatusTag>
                        : d.coverRepair?.stage === "saving" ? (
                          d.coverRepair.verification === "pending-review"
                            ? <StatusTag tone="active">封面复审中</StatusTag>
                            : <StatusTag tone="waiting">封面待核对</StatusTag>
                        ) : d.coverIssue && d.coverRepair?.stage !== "saved" ? <StatusTag tone="waiting">封面待修复</StatusTag>
                        : d.activeAction === "discover_numbers" ? <StatusTag tone="active">识别集号中</StatusTag>
                        : d.rebuild ? <RebuildTag drama={d} />
                        : <DramaStage episodes={d.episodes} filter={filter} />}
                    </TableCell>
                    <TableCell className={`select-text text-xs ${d.recoveryState === "editing" || d.coverRepair?.verification === "conflict" || d.episodes.some(ep => ["upload_failed", "rejected"].includes(ep.stage ?? "")) || d.batch?.hold ? "text-destructive" : "text-muted-foreground"}`}>
                      <OverflowText>{repairFailure(d)}</OverflowText>
                    </TableCell>
                    <TableCell className={`select-text text-xs ${liveAudit === 2 ? "text-destructive" : "text-muted-foreground"}`}>
                      <OverflowText>{d.coverRepair?.rejection ?? d.dramaAuditReason}</OverflowText>
                    </TableCell>
                    <TableCell className="text-muted-foreground tabular-nums">
                      {new Date(d.updatedAt ?? d.createdAt!).toLocaleString("zh-CN", {
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: false,
                      })}
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center justify-end gap-1">
                        <RepairCleanupButton drama={d} disabled={!!busy} onDone={load} />
                        {!titleRejected && status === 2 && d.episodes.some((ep) => ep.stage === "upload_failed") && (
                          <Button
                            size="xs"
                            disabled={!!busy || serviceDisabled}
                            title={serviceDisabled ? "请先启动改剧服务" : "修复失败原因后，恢复同一重建任务"}
                            onClick={(event) => {
                              event.stopPropagation();
                              retryRebuild(d);
                            }}
                          >
                            {d.rebuild?.phase === "creating" ? "核对建剧" : "重试重建"}
                          </Button>
                        )}
                        {canPrepare(d, status === 2) && (
                          <Button
                            size="xs"
                            disabled={!!busy || serviceDisabled}
                            title={serviceDisabled ? "请先启动改剧服务" : undefined}
                            onClick={(event) => {
                              event.stopPropagation();
                              prepareAction(d);
                            }}
                          >
                            {status === 2 ? "整剧重建" : "一键替换"}
                          </Button>
                        )}
                        <Button
                          size="xs"
                          variant="outline"
                          aria-label={"查看" + d.title + "的改剧详情"}
                          onClick={() => select(keyOf(d))}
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
                  setFilter([]);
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
            setRebuildConfirm(false);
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
                disabled={!!busy || locked || serviceDisabled}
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
              <RepairBrowserButton accountKey={current.accountKey} />
              <RepairCleanupButton drama={current} disabled={!!busy} onDone={load} />
              {!!(check?.unresolved.length || current.batch?.hold?.includes("作品名称缺少明确集号")) && (
                <Button size="sm" variant="outline" disabled={!!busy || locked || serviceDisabled}
                  onClick={() => void run("正在下载母版并自动识别空白集号", async () => {
                    const result = await api.identifyBlanks(current);
                    if (result.matched || !result.total) await api.addIssues(current);
                    setCheck(await api.checkWorks(current));
                    toast.info(`已识别 ${result.matched} / ${result.total} 条空白作品。${result.matched ? "新识别的问题集已补入任务，需修改验收后才能上传。" : "仍无唯一对应结果，原剧已保留。"}`);
                  })}
                >自动识别空白集号</Button>
              )}
              {canPrepare(current, rebuilding) && (
                <Button size="sm" disabled={!!busy || serviceDisabled} onClick={() => prepareAction(current)}>
                  {rebuilding ? "整剧重建" : "一键替换"}
                </Button>
              )}
              {rebuilding && current.episodes.some((ep) => ep.stage === "upload_failed") && (
                <Button size="sm" disabled={!!busy || serviceDisabled} onClick={() => retryRebuild(current)}>
                  {current.rebuild?.phase === "creating" ? "核对建剧" : "重试重建"}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => void api.open(current).catch((e) => toast.error(String(e)))}
              >
                <FolderOpenIcon />
                打开剧目目录
              </Button>
              {current.coverRepair?.stage !== "title_rejected" && (current.coverIssue || current.coverRepair?.stage === "saving") && current.coverRepair?.stage !== "saved" && (
                <Button variant="outline" size="sm" disabled={!!busy || serviceDisabled || !!current.activeAction}
                  onClick={() => void run("正在核对或更换封面", () => api.repairCover(current))}>
                  {current.coverRepair?.stage === "saving" ? "核对封面结果" : "修复封面"}
                </Button>
              )}
              {!locked && downloadable.length > 0 && (
                <Button
                  disabled={!!busy || serviceDisabled}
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
            <div className="text-xs text-muted-foreground">改剧集号：<span className="select-text tabular-nums">{episodeRanges(current.episodes.map(ep => ep.position)).join("、")}</span></div>
            {current.cleanedAt && <p className="text-xs text-muted-foreground">上次素材清理：{new Date(current.cleanedAt).toLocaleString("zh-CN", { hour12: false })}</p>}
            {current.numberCheckNote && <p className="text-xs text-muted-foreground">自动识别：{current.numberCheckNote}</p>}
            {current.coverRepair?.stage === "title_rejected" ? (
              <p role="alert" className="select-text text-xs text-destructive">
                {current.coverNote} 请在拼多多后台核对并修改剧名。原有成片和回执已保留。
              </p>
            ) : current.coverNote && <p role="status" className="select-text text-xs text-muted-foreground">封面：{current.coverNote}</p>}
            {current.coverIssue && <p className="select-text text-xs text-destructive">详情顶部提示：{current.coverIssue}</p>}
            {current.recoveryNote && <p role="status" className="select-text text-xs text-muted-foreground">自动恢复：{current.recoveryNote}</p>}
            {serviceDisabled && <p role="status" className="text-xs text-muted-foreground">
              {!worker ? "正在确认服务状态，请稍候。" : worker.busy ? "正在等待当前任务完成后停止。" : "服务未启动，处理按钮已禁用。请关闭详情并点击顶部「启动」。"}
            </p>}
            {!!repairIssue(current) && (
              <div role="status" className="select-text rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                失败原因 / 平台提示：{repairIssue(current)}
              </div>
            )}
            {rebuilding && <RebuildStatus drama={current} />}
            {current.episodes.every((ep) => ["replaced", "rebuilt"].includes(ep.stage ?? "")) && (
              <div role="status" className="text-xs text-muted-foreground">
                {current.rebuild ? "新剧" : "整剧"} ID{" "}
                {current.dramaAuditTopic || current.rebuild?.newTopic || current.topic}
                {" · 审核"}
                {auditLabel(current.dramaAuditStatus)}
                {worker?.running ? " · 后台每 10 分钟查审" : " · 服务停止，暂不查审"}
                {current.dramaAuditNote && (
                  <span className="ml-2 text-destructive">{current.dramaAuditNote}</span>
                )}
              </div>
            )}
            <BatchStatus drama={{ ...current, mode: rebuilding ? "rebuild" : current.mode }} />
            {check && (
              <div className="flex flex-wrap items-center gap-2 text-xs" role="status">
                <span className="text-muted-foreground">
                  已核对作品 · {check.issues.length} 集有问题
                </span>
                {check.binding && <span className="select-text">{check.binding.note}</span>}
                {check.rebuildBlocked && (
                  <span className="text-destructive">{check.rebuildBlocked}</span>
                )}
                {check.dramaAuditReason && <span className="select-text text-destructive">平台审核提示：{check.dramaAuditReason}</span>}
                {canReuse && (
                  <ReuseApprovedDialog
                    drama={current}
                    busy={!!busy || serviceDisabled}
                    open={rebuildConfirm}
                    onOpenChange={setRebuildConfirm}
                    submit={() =>
                      void run("核对成片版本并交接", async () => {
                        await api.queueRebuild(current);
                        setRebuildConfirm(false);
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
                      disabled={!!busy || serviceDisabled}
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
                  <TableHead className="w-24">处理状态</TableHead>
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
                      {ep.desc ? <OverflowText>{ep.desc}</OverflowText> : ""}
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
                        {ep.note ? <OverflowText>{ep.note}</OverflowText> : ""}
                      </TableCell>
                    )}
                    <TableCell className="select-text font-mono text-[11px] tabular-nums text-muted-foreground">
                      <OverflowText dir="rtl" className="text-left">
                        {ep.feedId}
                      </OverflowText>
                    </TableCell>
                    <TableCell className="select-text font-mono text-[11px] tabular-nums text-muted-foreground">
                      <OverflowText dir="rtl" className="text-left">
                        {ep.newId || ""}
                      </OverflowText>
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-1.5">
                        {ep.warning ? (
                          <span className="text-xs text-destructive">需核对原视频</span>
                        ) : (
                          <>
                            {!locked &&
                              ["queued", "downloaded", "rejected"].includes(ep.stage!) && (
                                <Button
                                  disabled={!!busy || serviceDisabled}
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
                              ([
                                "queued",
                                "downloaded",
                                "ready",
                                "pending_upload",
                                "rejected",
                                "upload_failed",
                              ].includes(ep.stage!) || (ep.versionConflict && ["review", "approved"].includes(ep.stage!))) && (
                                <Button
                                  disabled={!!busy || serviceDisabled}
                                  variant="outline"
                                  size="sm"
                                  onClick={() => setPlan({ ep, choose: true, text: "" })}
                                >
                                  {ep.versionConflict ? "验收新版" : "选择成片"}
                                </Button>
                              )}
                            {current.coverRepair?.stage !== "title_rejected" && !ep.versionConflict && current.rebuild?.phase !== "creating" && (ep.stage === "ready" || ep.stage === "upload_failed") && (
                              <Button
                                disabled={!!busy || serviceDisabled || !!check?.rebuildBlocked}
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
                            {!rebuilding && !ep.versionConflict && (ep.stage !== "approved" || current.coverRepair?.stage !== "title_rejected") &&
                              ["accepted", "review", "approved"].includes(ep.stage!) && (
                                <Button
                                  disabled={!!busy || serviceDisabled}
                                  size="sm"
                                  onClick={() =>
                                    ep.stage === "approved"
                                      ? prepareAction(current)
                                      : void run("正在复查审核", () => review(current, ep))
                                  }
                                >
                                  {ep.stage === "approved" ? "整剧替换" : "查询审核"}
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
                  ? plan.ep.versionConflict
                    ? "请复看新版并填写实际改动。验收后后台会使用新版，已提交的旧版回执将保留在历史记录中。"
                    : "请填写这版成片的实际改动，再选择视频进行验收。"
                  : plan.ep.stage === "ready"
                    ? "保存方案后，已验收成片会由后台自动交接上传。"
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
                  !!busy || (plan.choose && serviceDisabled) ||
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
                disabled={!!busy || serviceDisabled || (!confirm.protocol && !!check?.rebuildBlocked)}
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
