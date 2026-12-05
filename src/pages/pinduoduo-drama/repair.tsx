import { Button } from "@/components/ui/button";
import { PinduoduoDramaServiceControlPage } from "./service-control";
import { pinduoduoRepairService, type RepairList } from "@/platforms/pinduoduo-drama/repair-service";
import { routePath } from "@/config/navigation";
import { Input } from "@/components/ui/input";
import { useNavigate } from "react-router-dom";
import { useNotification } from "@/hooks/use-notification";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useEffect, useState } from "react";

export function PinduoduoRepairPage() {
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<{ search: string; offset: number; data: RepairList }>();
  const [request, setRequest] = useState({ search: "", offset: 0 });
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
  return <>
    <div className="flex items-center justify-between gap-3 px-4 pt-4">
      <p className="text-xs text-muted-foreground">在启动服务页勾选账号，点击「改剧」逐部检查短剧，分析有问题的集。这里显示已领取的视频和处理进度。</p>
      <Button size="sm" variant="outline" onClick={() => {
        setError("");
        void pinduoduoRepairService.openTable().catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
      }}>打开改剧表</Button>
    </div>
    <section className="mx-4 mt-4 space-y-3" aria-label="按规则分析视频">
      <h2 className="text-sm font-medium">按规则分析视频</h2>
      <p className="text-xs text-muted-foreground">在改剧表的「规则引擎」里维护分析重点和修改方法。可从已有处理记录重新分析指定视频。</p>
      <form className="flex gap-2" onSubmit={event => { event.preventDefault(); list(query.trim(), 0); }}>
        <Input aria-label="搜索处理记录" value={query} maxLength={300} onChange={event => setQuery(event.target.value)} placeholder="视频标题、ID 或拒绝原因" />
        <Button variant="outline" disabled={busy || loading} type="submit">查找视频</Button>
      </form>
      {loading && <p role="status" className="text-xs text-muted-foreground">正在读取视频列表…</p>}
      {page && <div className="max-h-80 space-y-2 overflow-auto text-sm">
        {page.data.rows.map(({ fields }) => <div className="flex items-center justify-between gap-3 border-b py-2" key={fields["视频ID"]}>
          <div><p>{fields["视频标题"] || fields["剧名"] || fields["视频ID"]}</p>
            <p className="text-xs text-muted-foreground">{fields["处理状态"]} · {fields["视频ID"]} · {fields["拒绝原因"] || "未给出原因"}</p></div>
          <DropdownMenu>
            <DropdownMenuTrigger disabled={busy || loading} render={<Button type="button" size="sm" className="shrink-0">改剧</Button>} />
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={fields["处理状态"] !== "待修改"} onClick={() => void run(async () => {
                await pinduoduoRepairService.editVideo(fields["视频ID"]!);
                list(page.search, page.offset);
              })}>AI 修改并保存本地</DropdownMenuItem>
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
    </section>
    <PinduoduoDramaServiceControlPage />
  </>;
}
