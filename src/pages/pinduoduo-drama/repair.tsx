import { RepairReplayLink } from "./repair-replay-link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Button } from "@/components/ui/button";
import { RepairQueuePanel } from "./repair-queue-panel";
import { pinduoduoRepairService, type RepairList } from "@/platforms/pinduoduo-drama/repair-service";
import { routePath } from "@/config/navigation";
import { Input } from "@/components/ui/input";
import { useNavigate } from "react-router-dom";
import { useNotification } from "@/hooks/use-notification";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useCallback, useEffect, useState } from "react";

export function PinduoduoRepairPage() {
  const [error, setError] = useState("");
  const [report, setReport] = useState<{ key: string; title: string; text: string; trace: string }>();
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<{ search: string; offset: number; data: RepairList }>();
  const [request, setRequest] = useState({ search: "", offset: 0 });
  const refreshRows = useCallback(() => setRequest(current => ({ ...current })), []);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  useNotification(error, "error", "改剧操作失败");
  async function run(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void pinduoduoRepairService.list(request).then(data => {
      if (active) setPage({ ...request, data });
    }).catch(reason => {
      if (active) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [request]);
  function list(search: string, offset: number) {
    setRequest({ search, offset });
  }
  function analyze(key: string, local: boolean) {
    void run(async () => {
      const state = await pinduoduoRepairService.analyze(key, local);
      if (state) navigate(routePath("pinduoduo-drama/script-ai"), { state });
    });
  }
  return <main className="space-y-4 p-4">
    <div className="flex items-center justify-between gap-3">
      <div><h1 className="text-lg font-semibold">按账号改剧</h1><p className="text-xs text-muted-foreground">逐个检查所选账号的问题剧集，修改完成后保存到本地，等待补传。</p></div>
      <Button size="sm" variant="outline" onClick={() => {
        setError("");
        void pinduoduoRepairService.openTable().catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
      }}>打开改剧表</Button>
    </div>
    <RepairQueuePanel onQueueChange={refreshRows} />
    <section className="space-y-3 rounded-lg border bg-card p-4" aria-label="全部处理记录">
      <h2 className="text-sm font-medium">全部处理记录</h2>
      <p className="text-xs text-muted-foreground">在改剧表的「规则引擎」里维护分析重点和修改方法。可从已有处理记录重新分析指定视频。</p>
      <form className="flex gap-2" onSubmit={event => { event.preventDefault(); list(query.trim(), 0); }}>
        <Input aria-label="搜索处理记录" value={query} maxLength={300} onChange={event => setQuery(event.target.value)} placeholder="视频标题、ID 或拒绝原因" />
        <Button variant="outline" disabled={busy || loading} type="submit">查找视频</Button>
      </form>
      {loading && <p role="status" className="text-xs text-muted-foreground">正在读取视频列表…</p>}
      {page && <div className="max-h-80 space-y-2 overflow-auto text-sm">
        {page.data.rows.map(({ fields }) => <div className="flex items-center justify-between gap-3 border-b py-2" key={fields["视频ID"]}>
          <div><p>{fields["视频标题"] || fields["剧名"] || fields["视频ID"]}</p>
            <p className="text-xs text-muted-foreground">{fields["归属主体"] || "主体未记录"} · {fields["处理状态"]} · {fields["视频ID"]} · {fields["拒绝原因"] || "未给出原因"}</p></div>
          <DropdownMenu>
            <DropdownMenuTrigger disabled={busy || loading} render={<Button type="button" size="sm" className="shrink-0">改剧</Button>} />
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={!fields["分析与修改方案"]?.includes("分析报告：")} onClick={() => void run(async () => {
                const [text, trace] = await Promise.all([pinduoduoRepairService.report(fields["视频ID"]!), pinduoduoRepairService.trace(fields["视频ID"]!)]);
                setReport({ key: fields["视频ID"]!, title: fields["视频标题"] || fields["视频ID"]!, text, trace });
              })}>查看报告与执行日志</DropdownMenuItem>
              <DropdownMenuItem disabled={!fields["分析与修改方案"]?.includes("分析报告：")} onClick={() => void run(() => pinduoduoRepairService.openAssets(fields["视频ID"]!))}>打开本集资产目录</DropdownMenuItem>
              <DropdownMenuItem disabled={fields["处理状态"] !== "待修改"} onClick={() => void run(async () => {
                await pinduoduoRepairService.editVideo(fields["视频ID"]!);
                list(page.search, page.offset);
              })}>AI 修改并保存本地</DropdownMenuItem>
              {["待人工复核","处理失败","待修改"].includes(fields["处理状态"]!) && <DropdownMenuItem onClick={() => void run(async () => {
                await pinduoduoRepairService.requeue(fields["视频ID"]!);
                list(page.search,page.offset);
              })}>重新排队分析并改剧</DropdownMenuItem>}
              <DropdownMenuItem onClick={() => analyze(fields["视频ID"]!, false)}>分析视频链接</DropdownMenuItem>
              <DropdownMenuItem onClick={() => analyze(fields["视频ID"]!, true)}>选择本地原片分析</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>)}
        <div className="flex items-center gap-2">
          <span>{page.data.total ? `${page.offset + 1}–${page.offset + page.data.rows.length} / ${page.data.total}` : "没有找到视频"}</span>
          {page.offset > 0 && <Button size="sm" disabled={busy || loading} variant="ghost" onClick={() => list(page.search, page.offset - 25)}>上一页</Button>}
          {page.offset + 25 < page.data.total && <Button size="sm" disabled={busy || loading} variant="ghost" onClick={() => list(page.search, page.offset + 25)}>下一页</Button>}
        </div>
      </div>}
      {report && <article className="space-y-2 rounded border p-4">
        <header className="flex items-center justify-between"><h3>{report.title} · 分析报告</h3><Button variant="ghost" size="sm" onClick={() => setReport(undefined)}>收起报告</Button></header>
        <details className="rounded border px-3 py-2"><summary className="cursor-pointer text-sm font-medium">规则、提示词与执行日志</summary><pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap break-all text-xs">{report.trace}</pre></details>
        <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{ img: () => null, a: ({children, href}) => <RepairReplayLink href={href} videoKey={report.key}>{children}</RepairReplayLink> }}>{report.text}</ReactMarkdown>
      </article>}
    </section>
  </main>;
}
