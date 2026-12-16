import { StateView } from "@/components/ui/state-view";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ListFilterSelect } from "@/components/list-filter-menu";
import {
  UndoIcon,
  ChevronDownIcon,
  ListChecksIcon,
  SearchIcon,
  RefreshIcon,
} from "@/components/ui/solar-icons";
import { RepairReplayLink } from "./repair-replay-link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Button } from "@/components/ui/button";
import { RepairQueuePanel } from "./repair-queue-panel";
import {
  pinduoduoRepairService,
  type RepairList,
} from "@/platforms/pinduoduo-drama/repair-service";
import { routePath } from "@/config/navigation";
import { Input } from "@/components/ui/input";
import { useNavigate } from "react-router-dom";
import { useNotification } from "@/hooks/use-notification";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useCallback, useEffect, useState } from "react";

const statusColors: Record<string, string> = {
  待人工复核: "bg-[#fff1d6] text-[#ad5700] dark:bg-[#302008] dark:text-[#ffca16]",
  待修改: "bg-[#fff1d6] text-[#ad5700] dark:bg-[#302008] dark:text-[#ffca16]",
  处理失败: "bg-[#feebec] text-[#ce2c31] dark:bg-[#3b1219] dark:text-[#ff9592]",
  待补传: "bg-[#e6f6eb] text-[#218358] dark:bg-[#132d21] dark:text-[#3dd68c]",
  分析中: "bg-[#e6f4fe] text-[#0d74ce] dark:bg-[#0d2847] dark:text-[#70b8ff]",
  修改中: "bg-[#e6f4fe] text-[#0d74ce] dark:bg-[#0d2847] dark:text-[#70b8ff]",
};
const recordLayout =
  "grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-1 px-4 @2xl:grid-cols-[minmax(0,1.25fr)_minmax(0,0.8fr)_6rem_minmax(0,1fr)_5rem]";

export function PinduoduoRepairPage() {
  const [error, setError] = useState("");
  const [report, setReport] = useState<{
    key: string;
    title: string;
    text: string;
    trace: string;
  }>();
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<{ search: string; offset: number; data: RepairList }>();
  const [request, setRequest] = useState({ search: "", offset: 0, status: "" });
  const refreshRows = useCallback(() => setRequest((current) => ({ ...current })), []);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  useNotification(error, "error", "改剧操作失败");
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void pinduoduoRepairService
      .list(request)
      .then((data) => {
        if (active) setPage({ ...request, data });
      })
      .catch((reason) => {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [request]);
  function list(search: string, offset: number, status = request.status) {
    setRequest({ search, offset, status });
  }
  function analyze(key: string, local: boolean) {
    void run(async () => {
      const state = await pinduoduoRepairService.analyze(key, local);
      if (state) navigate(routePath("pinduoduo-drama/script-ai"), { state });
    });
  }
  const statuses = Object.keys(page?.data.summary ?? {});
  if (request.status && !statuses.includes(request.status)) statuses.push(request.status);
  const filtered = !!(request.search || request.status);
  return (
    <main className="mx-auto max-w-screen-2xl space-y-4 p-4 lg:p-6">
      <header className="flex items-center justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-lg font-semibold">按账号改剧</h1>
          <p className="text-xs text-muted-foreground">
            逐个检查账号下的问题剧集，修改后保存到本地，等待补传。
          </p>
        </div>
        <Button
          variant="outline"
          title="在改剧表的「规则引擎」中设置分析重点和修改方法"
          onClick={() => {
            setError("");
            void pinduoduoRepairService
              .openTable()
              .catch((reason) =>
                setError(reason instanceof Error ? reason.message : String(reason)),
              );
          }}
        >
          <ListChecksIcon />
          打开改剧表
        </Button>
      </header>
      <RepairQueuePanel onQueueChange={refreshRows} />
      <section
        className="@container rounded-xl border bg-card"
        aria-label="全部处理记录"
        aria-busy={loading}
      >
        <div className="flex flex-wrap items-center gap-3 p-4">
          <h2 className="mr-auto flex items-center gap-2 text-sm font-semibold">
            处理记录
            {page && (
              <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
                {page.data.total}
              </span>
            )}
          </h2>
          <form
            role="search"
            aria-label="处理记录筛选"
            className="flex w-full flex-wrap items-center gap-2 @2xl:w-auto"
            onSubmit={(event) => {
              event.preventDefault();
              list(query.trim(), 0);
            }}
          >
            <ListFilterSelect group={{
              key: "status",
              label: "处理状态",
              value: request.status || "all",
              defaultValue: "all",
              onChange: (value) => list(query.trim(), 0, value === "all" ? "" : value),
              options: [
                { value: "all", label: "全部" },
                ...statuses.map((status) => ({
                  value: status,
                  label: status.replace(/^已/, ""),
                  count: page?.data.summary[status] ?? 0,
                })),
              ],
            }} />
            <div className="relative min-w-44 flex-1 @2xl:w-64">
              <Input
                type="search"
                className="pr-9 text-xs md:text-xs"
                aria-label="搜索处理记录"
                value={query}
                maxLength={300}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="标题、ID、主体或拒绝原因"
              />
              <Button
                className="absolute top-0 right-0"
                size="icon"
                aria-label="查找视频"
                variant="ghost"
                disabled={busy || loading}
                type="submit"
              >
                <SearchIcon />
              </Button>
            </div>
            {filtered && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setQuery("");
                  list("", 0, "");
                }}
              >
                重置
              </Button>
            )}
            <Button
              type="button"
              size="icon"
              variant="outline"
              aria-label="刷新记录"
              title="刷新记录"
              disabled={busy || loading}
              onClick={refreshRows}
            >
              <RefreshIcon className={loading ? "motion-safe:animate-spin" : ""} />
            </Button>
          </form>
        </div>
        {!page && (
          <StateView variant={loading ? "loading" : "error"} title={loading ? "正在读取记录" : "读取记录失败"}
            action={!loading && <Button size="sm" variant="outline" disabled={busy} onClick={refreshRows}><RefreshIcon data-icon="inline-start" />重试</Button>} />
        )}
        {page && (
          <>
            <div
              className={`${recordLayout} hidden border-y bg-muted/50 py-2 text-xs text-muted-foreground @2xl:grid`}
            >
              <span>视频信息</span>
              <span>归属主体</span>
              <span>处理状态</span>
              <span>拒绝原因</span>
              <span className="text-center">操作</span>
            </div>
            <div className="divide-y border-t text-sm @2xl:border-0">
              {page.data.rows.map(({ fields }) => {
                const title = fields["视频标题"] || fields["剧名"] || fields["视频ID"];
                const status = fields["处理状态"] || "待分析";
                return (
                  <div className={`${recordLayout} py-3 hover:bg-muted/30`} key={fields["视频ID"]}>
                    <div className="min-w-0 space-y-1">
                      <p className="truncate font-medium" title={title}>
                        {title}
                      </p>
                      <p
                        className="truncate text-xs text-muted-foreground"
                        title={fields["视频ID"]}
                      >
                        ID {fields["视频ID"]}
                      </p>
                    </div>
                    <span
                      className="col-span-full row-start-2 truncate text-xs text-muted-foreground @2xl:col-auto @2xl:row-auto"
                      title={fields["归属主体"]}
                    >
                      {fields["归属主体"] || "主体未记录"}
                    </span>
                    <span
                      className={`w-fit rounded-md px-2 py-1 text-xs ${statusColors[status] ?? "bg-muted text-muted-foreground"}`}
                    >
                      {status}
                    </span>
                    <p className="col-span-full row-start-3 break-all text-xs leading-5 @2xl:col-auto @2xl:row-auto">
                      {fields["拒绝原因"] || "—"}
                    </p>
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        disabled={busy || loading}
                        render={
                          <Button type="button" variant="outline" className="justify-self-end">
                            改剧
                            <ChevronDownIcon />
                          </Button>
                        }
                      />
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          disabled={!fields["分析与修改方案"]?.includes("分析报告：")}
                          onClick={() =>
                            void run(async () => {
                              const [text, trace] = await Promise.all([
                                pinduoduoRepairService.report(fields["视频ID"]!),
                                pinduoduoRepairService.trace(fields["视频ID"]!),
                              ]);
                              setReport({
                                key: fields["视频ID"]!,
                                title: fields["视频标题"] || fields["视频ID"]!,
                                text,
                                trace,
                              });
                            })
                          }
                        >
                          查看报告与执行日志
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={!fields["分析与修改方案"]?.includes("分析报告：")}
                          onClick={() =>
                            void run(() => pinduoduoRepairService.openAssets(fields["视频ID"]!))
                          }
                        >
                          打开本集资产目录
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={fields["处理状态"] !== "待修改"}
                          onClick={() =>
                            void run(async () => {
                              await pinduoduoRepairService.editVideo(fields["视频ID"]!);
                              list(page.search, page.offset);
                            })
                          }
                        >
                          AI 修改并保存本地
                        </DropdownMenuItem>
                        {["待人工复核", "处理失败", "待修改"].includes(fields["处理状态"]!) && (
                          <DropdownMenuItem
                            onClick={() =>
                              void run(async () => {
                                await pinduoduoRepairService.requeue(fields["视频ID"]!);
                                list(page.search, page.offset);
                              })
                            }
                          >
                            重新排队分析并改剧
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem onClick={() => analyze(fields["视频ID"]!, false)}>
                          分析视频链接
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => analyze(fields["视频ID"]!, true)}>
                          选择本地原片分析
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                );
              })}
              {!page.data.rows.length && (
                <StateView
                  variant={loading ? "loading" : filtered ? "search" : "empty"}
                  title={loading ? "正在读取记录" : filtered ? "没有符合条件的记录" : "暂无处理记录"}
                  action={!loading && filtered && <Button size="sm" variant="outline" disabled={busy} onClick={() => { setQuery(""); list("", 0, ""); }}><UndoIcon data-icon="inline-start" />清除筛选</Button>}
                />
              )}
            </div>
            {(page.offset > 0 || page.data.total > 25) && (
              <footer className="flex items-center justify-end gap-2 border-t p-3 text-xs">
                <span className="mr-auto tabular-nums text-muted-foreground">
                  {page.data.rows.length
                    ? `${page.offset + 1}–${page.offset + page.data.rows.length} / ${page.data.total}`
                    : "本页暂无记录"}
                </span>
                <Button
                  disabled={busy || loading || !page.offset}
                  variant="outline"
                  onClick={() => list(page.search, page.offset - 25)}
                >
                  上一页
                </Button>
                <Button
                  disabled={busy || loading || page.offset + 25 >= page.data.total}
                  variant="outline"
                  onClick={() => list(page.search, page.offset + 25)}
                >
                  下一页
                </Button>
              </footer>
            )}
          </>
        )}
        {report && (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) setReport(undefined);
            }}
          >
            <DialogContent className="max-h-[85vh] grid-rows-[auto_minmax(0,1fr)] sm:max-w-3xl">
              <DialogTitle className="truncate pr-8">分析报告｜{report.title}</DialogTitle>
              <article className="min-w-0 space-y-4 overflow-auto leading-6 [overflow-wrap:anywhere] [&_h2]:font-semibold [&_h3]:font-semibold [&_li]:ml-5 [&_ol]:list-decimal [&_ul]:list-disc [&_td]:border [&_td]:p-2 [&_th]:border [&_th]:p-2">
                <details className="rounded border px-3 py-2">
                  <summary className="cursor-pointer text-sm font-medium">
                    规则、提示词与执行日志
                  </summary>
                  <pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap break-all text-xs">
                    {report.trace}
                  </pre>
                </details>
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  skipHtml
                  components={{
                    img: () => null,
                    a: ({ children, href }) => (
                      <RepairReplayLink href={href} videoKey={report.key}>
                        {children}
                      </RepairReplayLink>
                    ),
                  }}
                >
                  {report.text}
                </ReactMarkdown>
              </article>
            </DialogContent>
          </Dialog>
        )}
      </section>
    </main>
  );
}
