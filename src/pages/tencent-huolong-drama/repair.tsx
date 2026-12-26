import { StatusTag } from "@/components/ui/status-tag";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { WorkspaceActions, useWorkspacePageActive } from "@/components/workspace-toolbar";
import { LoginStatus } from "@/pages/shared/collection-login-status";
import { tencentHuolongDramaService } from "@/platforms/tencent-huolong-drama/service";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { repair, repairRow, fieldLabels, type Snapshot } from "@/platforms/tencent-huolong-drama/repair";

import { FilterToolbar, FilterSearchField } from "@/components/filter-controls";
import { ListFilterMenu } from "@/components/list-filter-menu";
import { BasicSelect } from "@/components/ui/basic-select";
import { StateView } from "@/components/ui/state-view";
import { CopyIcon, ListIcon, UserSearchIcon } from "@/components/ui/solar-icons";
import { toast } from "@/components/ui/notifications";
const headers = ["剧名", "账号", "问题分类", "具体驳回原因", "专辑CID", "编辑链接", "审核说明原文",
  "字段报错原文(JSON)", "创建时间", "视频数", "审核状态", "审核码", "上架状态", "上架码", ...Object.values(fieldLabels)];
const pageSize = 50;

export function HuolongRepairPage() {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<ReturnType<typeof repairRow>>();
  const activePage = useWorkspacePageActive();
  const [statuses, setStatuses] = useState<Awaited<ReturnType<typeof repair.status>>>([]);
  const [uploadAccounts, setUploadAccounts] = useState<Awaited<ReturnType<typeof tencentHuolongDramaService.listAccounts>>>([]);
  const [sourceId, setSourceId] = useState("");
  const [accounts, setAccounts] = useState<Awaited<ReturnType<typeof repair.accounts>>>([]);
  const [id, setId] = useState("");
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string[]>([]);
  const [page, setPage] = useState(0);
  const name = accounts.find(a => a.accountId === id)?.accountName ?? "";

  useEffect(() => {
    if (!activePage) return;
    let active = true;
    repair.accounts().then(data => {
      if (!active) return;
      setAccounts(data);
      setId(previous => data.some(a => a.accountId === previous) ? previous : data[0]?.accountId ?? "");
    }).catch(e => setError(String(e)));
    return () => { active = false; };
  }, [activePage]);

  useEffect(() => {
    if (!activePage || !id) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const states = await repair.status().catch(() => []);
      if (!active) return;
      setStatuses(states);
      timer = setTimeout(refresh, 5000);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [activePage, id]);

  useEffect(() => {
    if (!id) return;
    let active = true;
    setSelected(undefined);
    setSnapshot(undefined);
    setError("");
    setQuery("");
    setCategory([]);
    setPage(0);
    repair.list(id).then(data => { if (active) setSnapshot(data); })
      .catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [id]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }
  function start() {
    void run(async () => {
      setProgress("正在获取专辑列表…");
      let active = true;
      const timer = window.setInterval(() => {
        void repair.progress(id).then(p => {
          if (active && p && p.total !== null) setProgress(`正在获取详情 ${p.done} / ${p.total}`);
        }).catch(() => undefined);
      }, 1000);
      try {
        setSnapshot(await repair.start(id));
        setPage(0);
        setCategory([]);
        setQuery("");
      } finally {
        active = false;
        window.clearInterval(timer);
        setProgress("");
      }
    });
  }

  const current = snapshot?.accountId === id ? snapshot : undefined;
  const rows = useMemo(() => current?.tasks.map(task => repairRow(task, name + " (" + id + ")")) ?? [], [current, name, id]);
  const categories = useMemo(() => [...new Set(rows.flatMap(row => row.categories))], [rows]);
  const visible = rows.filter(row => (!category.length || category.some(value => row.categories.includes(value))) &&
    (!query.trim() || row.cells.slice(0, 5).join(" ").toLowerCase().includes(query.trim().toLowerCase())));
  const pages = Math.max(1, Math.ceil(visible.length / pageSize));

  const columns = expanded ? headers.map((_, i) => i) : [0, 4, 1, 9, 2, 3, 8];
  const responsiveColumn = (i: number) => expanded ? "" :
    i === 4 ? "hidden @min-[1040px]:table-cell" : i === 8 ? "hidden @min-[1180px]:table-cell" : "";
  const widths: Record<number, string> = {
    0: "w-40", 4: "w-32", 1: "w-28", 9: "w-16 text-right", 2: "w-40", 3: expanded ? "w-80" : "", 8: "w-36",
  };
  const reset = () => { setQuery(""); setCategory([]); setPage(0); };
  const add = () => {
    setError("");
    setSourceId("");
    setAdding(true);
    void tencentHuolongDramaService.listAccounts().then(setUploadAccounts).catch(() => setUploadAccounts([]));
  };
  const copy = async (value: string | number) => {
    try { await navigator.clipboard.writeText(String(value)); toast.success("已复制编辑链接"); }
    catch { toast.error("复制失败，请在详情中手动复制"); }
  };
  const login = statuses.find(s => s.accountId === id)?.state;
  const needsLogin = login === "not-logged-in" || login === "login-required" || login === "verification-required";

  return <main className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background font-workspace text-sm [&_[data-slot=button]]:text-xs">
    <WorkspaceActions label="改剧操作">
      <span className="text-xs text-muted-foreground" role="status">
        {progress || (current?.updatedAt ? "已同步" : "未启动")}
      </span>
      <Button size="sm" className="min-w-14" disabled={!id || busy} onClick={start} title="获取未通过且待上架的专辑">
        {progress ? "获取中" : "启动"}
      </Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={add}><UserSearchIcon />添加账号</Button>
      <Button size="sm" variant="outline" disabled={busy || !id} onClick={() => void run(() => repair.login(id))}>登录</Button>
    </WorkspaceActions>
    <header className="shrink-0 border-b pl-2.5 pr-4 py-1.5">
      <FilterToolbar label="改剧筛选">
        <BasicSelect className="w-44" triggerClassName="text-xs" prefixLabel="账号" aria-label="火龙账号"
          items={accounts.map(a => ({ value: a.accountId, label: a.accountName, detail: a.accountId }))}
          value={id || null} placeholder="请选择" disabled={busy || !accounts.length} onValueChange={setId} />
        {id && <LoginStatus state={login ?? "unknown"} />}
        <ListFilterMenu groups={[{
          key: "reason", label: "问题分类", searchable: true, values: category, defaultValue: "",
          options: [{ value: "", label: "全部", count: rows.length }, ...categories.map(value => ({
            value, label: value, count: rows.filter(r => r.categories.includes(value)).length,
          }))],
          onValuesChange: value => { setCategory(value); setPage(0); },
        }]} />
        <FilterSearchField label="搜索改剧任务" placeholder="搜索剧名、CID 或驳回原因"
          value={query} onChange={value => { setQuery(value); setPage(0); }} />
        <div className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
          <span className="tabular-nums">待改 <strong className="font-medium text-foreground">{rows.length}</strong> 部</span>
          <Button variant="outline" size="sm" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>
            <ListIcon />{expanded ? "常用列" : "全部列"}
          </Button>
        </div>
      </FilterToolbar>
    </header>
    {error && !adding && <p className="border-b px-4 py-2 text-xs text-destructive" role="alert">{error}</p>}
    <section className="min-h-0 flex-1 overflow-auto">
      {visible.length ? <Table stickyActions containerClassName="h-full overscroll-contain" aria-label="改剧剧目列表"
        className={`table-fixed [--table-row-height:34px] [--table-header-height:34px] [&_td]:py-1 ${expanded ? "min-w-[4700px]" : "min-w-[820px]"}`}>
        <TableHeader><TableRow>
          {columns.map(i => <TableHead key={headers[i]} className={`${widths[i] ?? "w-44"} ${responsiveColumn(i)}`}>{headers[i]}</TableHead>)}
          <TableHead className="w-28 text-right">操作</TableHead>
        </TableRow></TableHeader>
        <TableBody>{visible.slice(page * pageSize, (page + 1) * pageSize).map(row =>
          <TableRow key={row.cells[4]}>
            {columns.map(i => <TableCell key={headers[i]} className={`select-text truncate ${responsiveColumn(i)} ${i === 0 ? "font-medium" : i === 9 ? "text-right tabular-nums" : i === 2 ? "" : "text-muted-foreground"}`}>
              {i === 10 ? <StatusTag tone="error">{row.cells[i]}</StatusTag>
                : i === 12 && row.cells[i] ? (
                  <StatusTag tone={row.cells[13] === 4 ? "success" : row.cells[13] === 1 ? "waiting" : "neutral"}>
                    {row.cells[i]}
                  </StatusTag>
                ) : row.cells[i]}
            </TableCell>)}
            <TableCell className="text-right">
              <Button variant="ghost" size="xs" onClick={() => setSelected(row)}>详情</Button>
              <Button variant="ghost" size="icon-xs" aria-label="复制编辑链接" title="复制编辑链接" onClick={() => void copy(row.cells[5])}><CopyIcon /></Button>
            </TableCell>
          </TableRow>)}</TableBody>
      </Table> : progress || (id && !current && !error) ?
        <StateView className="h-full" variant="loading" title={progress || "正在读取改剧任务"} /> :
        rows.length ? <StateView className="h-full" title="没有匹配的任务"
          action={<Button size="sm" variant="outline" onClick={reset}>清空筛选</Button>} /> :
        <StateView className="h-full" variant="video" title={current?.updatedAt ? "暂无待改剧目" : "还没有改剧任务"}
          description={!id ? "添加火龙账号，或从传剧账号中选择。" : needsLogin ? "登录火龙账号后，启动获取未通过且待上架的专辑。" :
            current?.updatedAt ? "当前账号没有未通过且待上架的专辑。" : "启动后获取未通过且待上架的专辑。"}
          action={!id ? <Button size="sm" variant="outline" onClick={add}>添加火龙账号</Button> : undefined} />}
    </section>
    {current?.updatedAt && <footer className="flex shrink-0 items-center justify-end gap-3 border-t py-3 pl-4 pr-16 text-xs">
      <span className="mr-auto text-muted-foreground">上次同步 {new Date(current.updatedAt).toLocaleString()}</span>
      <Button size="xs" variant="outline" disabled={!page} onClick={() => setPage(page - 1)}>上一页</Button>
      <span>第 {page + 1} 页，共 {visible.length} 部</span>
      <Button size="xs" variant="outline" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</Button>
    </footer>}
    <Dialog open={!!selected} onOpenChange={open => { if (!open) setSelected(undefined); }}>
      {selected && <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogTitle className="select-text pr-8">{selected.cells[0]}</DialogTitle>
        <DialogDescription>{selected.cells[1]}　{selected.cells[4]}</DialogDescription>
        <div className="grid select-text gap-3 text-sm leading-6">
          <div className="flex items-center justify-between gap-3">
            <strong className="font-medium">{selected.cells[2]}</strong>
            <Button size="sm" variant="outline" onClick={() => void copy(selected.cells[5])}><CopyIcon />复制编辑链接</Button>
          </div>
          <p className="whitespace-pre-wrap">{String(selected.cells[3]).split(" ｜ ").join("\n")}</p>
          <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-2 border-t pt-3 text-xs leading-5">
            {[6, 8, 9, 10, 11, 12, 13, 5, 7].map(i => <div className="contents" key={i}>
              <dt className="text-muted-foreground">{headers[i]}</dt>
              <dd className="min-w-0 break-all">{selected.cells[i] ?? "—"}</dd>
            </div>)}
          </dl>
        </div>
      </DialogContent>}
    </Dialog>
    <Dialog open={adding} onOpenChange={setAdding}><DialogContent>
      <DialogTitle>添加火龙账号</DialogTitle>
      <DialogDescription>采集、改剧和传剧按火龙账号 ID 共用登录状态。采集账号已自动列出。</DialogDescription>
      <form className="grid gap-3" onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const key = String(data.get("id")).trim();
        void run(async () => {
          setAccounts(await repair.add(key, String(data.get("name")).trim()));
          setId(key);
          setAdding(false);
        });
      }}>
        <BasicSelect aria-label="选择传剧账号" value={sourceId} onValueChange={setSourceId}
          items={[{ value: "", label: "手动填写账号" },
            ...uploadAccounts.filter(a => !accounts.some(item => item.accountId === a.accountId)).map(a => ({
              value: a.accountId, label: a.accountName + "（传剧）", detail: a.accountId,
            }))]} />
        <Input key={"id" + sourceId} required name="id" placeholder="账号 ID" defaultValue={sourceId} readOnly={!!sourceId} />
        <Input key={"name" + sourceId} required name="name" placeholder="账号名称" defaultValue={uploadAccounts.find(a => a.accountId === sourceId)?.accountName ?? ""} />
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <Button type="submit" disabled={busy}>添加账号</Button>
      </form>
    </DialogContent></Dialog>
  </main>;
}
