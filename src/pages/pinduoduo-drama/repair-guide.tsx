import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { CopyIcon, CheckIcon } from "@/components/ui/solar-icons";
import { McpIcon } from "@/components/mcp-icon";
import { toast } from "@/components/ui/notifications";
import { episodesService as api, type RepairAccount } from "@/platforms/pinduoduo-drama/episodes";

const steps = [
  { value: "handoff", label: "剪好后交给软件上传" },
  { value: "edit", label: "只剪辑和复看" },
  { value: "download", label: "只下载原片" },
];

export function RepairGuide({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [accounts, setAccounts] = useState<RepairAccount[]>();
  const [key, setKey] = useState("");
  const [error, setError] = useState(false);
  const [scope, setScope] = useState("auto");
  const [step, setStep] = useState("handoff");
  const [titles, setTitles] = useState("");
  const [copied, setCopied] = useState("");
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setCopied("");
    setError(false);
    setAccounts(undefined);
    void api.accounts().then(
      (rows) => {
        if (cancelled) return;
        setAccounts(rows);
        setKey((prev) => prev || (rows.length === 1 ? rows[0].accountKey : ""));
      },
      () => {
        if (!cancelled) setError(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const account = accounts?.find((a) => a.accountKey === key);
  const ambiguous = (a: RepairAccount) =>
    accounts?.some(
      (other) =>
        other.accountKey !== a.accountKey &&
        other.name === a.name &&
        other.creatorName === a.creatorName,
    );
  const options = [
    { value: "", label: "让 AI 帮我选择" },
    ...(accounts ?? []).map((a) => ({
      value: a.accountKey,
      label:
        [...new Set([a.name, a.creatorName].filter(Boolean))].join(" / ") +
        (ambiguous(a) ? "（" + a.accountKey.slice(0, 8) + "）" : ""),
    })),
  ];
  const specific = scope === "specific";
  const lines = titles
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^《(.*)》$/, "$1")
        .trim(),
    )
    .filter(Boolean);
  const dramas = [...new Set(lines)];
  const duplicates = lines.length - dramas.length;
  const unavailable = !!key && !account;
  const intro = account
    ? "只处理「" +
      account.name +
      "」" +
      (account.creatorName ? "旗下的「" + account.creatorName + "」" : "") +
      (ambiguous(account) ? "（accountKey 以 " + account.accountKey.slice(0, 8) + " 开头）" : "") +
      "，无法唯一匹配时请先问我。"
    : "如果有多个拼多多账号，请先让我选一个。";
  const target = specific
    ? "只按下方名单逐部处理。每次向 pdd_next_repair 传一个剧名（target.title），只下载问题集。重名、未找到或没有问题集时记录原因并继续，最后汇总。"
    : "先继续未完成的剧。没有未完成的任务时，找一部问题剧建任务，下载问题集原片。";
  const finish =
    step === "download"
      ? "下载后列出剧名、问题集、原因和原片路径，不剪辑、不上传。"
      : step === "edit"
        ? "按问题逐集剪辑并复看，告诉我改了哪里和成片路径，不上传、不替换。"
        : "逐集剪辑、复看并验收，用 editPlan 记录实际修改时间段、改动和原因。本剧全部问题集都通过验收后，再用 pdd_handoff_episode 逐集交接。普通补传传 allowRebuild=false。审核失败的剧需先确认我已授权删除原剧并重建，再为该剧每集传 allowRebuild=true。软件核齐全集并换入成片后才会删除原剧、重新创建并绑定。任一集失败或未完成时整剧暂停，列出还缺哪些集。保留所有原片和成片，不等上传或审核。" +
          (specific ? "" : "本剧交接完就处理下一部，直到没有问题集。");
  const prompt =
    "请用 pdd-repair 和 DramaBridge MCP 处理拼多多短剧。" +
    intro +
    "\n" +
    target +
    "从作品管理按剧名查未通过作品，结合短剧详情核对。以作品名中的集号和视频 ID 为准，不按列表顺序猜集号。" +
    "\n" +
    (step === "download"
      ? ""
      : "逐集调用 pdd_prepare_drama 时，用 editPlan 写明原片时间段、具体改动和原因。") +
    finish +
    (specific
      ? "每部完成后继续下一部，名单处理完即停止。\n\n剧名清单（共 " +
        dramas.length +
        " 部）\n" +
        dramas.join("\n")
      : "");
  const hint = unavailable
    ? "所选账号不可用，请重新选择。"
    : specific && !dramas.length
      ? "粘贴剧名后生成指令。"
      : specific && dramas.some((name) => name.length > 160)
        ? "单个剧名不能超过 160 个字符，请检查是否每行一部。"
        : "";
  async function copy() {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(prompt);
    } catch {
      toast.error("复制失败，请手动选中指令复制");
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92vh] overflow-y-auto gap-3 p-4 sm:max-w-xl">
        <div className="space-y-2">
          <DialogTitle className="flex items-center gap-2">
            <McpIcon className="size-5" />用 AI 改剧
          </DialogTitle>
          <DialogDescription className="text-xs">
            选好账号和处理范围，把生成的指令发给已连接 DramaBridge MCP 的 Codex。
          </DialogDescription>
        </div>
        <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_11rem]">
          <div className="min-w-0 space-y-2">
            <p className="text-xs font-medium">改剧账号</p>
            <Select
              items={options}
              value={account ? key : ""}
              onValueChange={(v) => {
                if (v !== null) setKey(v);
              }}
              disabled={!accounts && !error}
            >
              <SelectTrigger className="w-full text-xs" aria-label="改剧账号">
                <SelectValue className="min-w-0 truncate">
                  {!accounts && !error
                    ? "正在读取账号…"
                    : options.find((o) => o.value === (account ? key : ""))?.label}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {options.map((o) => (
                  <SelectItem className="text-xs" key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {error && (
              <p className="text-xs text-destructive">读取失败，请在「改剧账号」检查连接。</p>
            )}
            {accounts?.length === 0 && (
              <p className="text-xs text-muted-foreground">请先在后台启用拼多多账号。</p>
            )}
          </div>
          <div className="space-y-2">
            <p className="text-xs font-medium">处理目标</p>
            <Select
              items={steps}
              value={step}
              onValueChange={(v) => {
                if (v) setStep(v);
              }}
            >
              <SelectTrigger className="w-full text-xs" aria-label="处理目标">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {steps.map((o) => (
                  <SelectItem key={o.value} value={o.value} className="text-xs">
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <Tabs value={scope} onValueChange={(v) => setScope(String(v))} className="gap-3">
          <TabsList aria-label="处理范围" className="w-full bg-muted">
            <TabsTrigger className="text-xs data-active:bg-background" value="auto">
              自动查找问题剧
            </TabsTrigger>
            <TabsTrigger className="text-xs data-active:bg-background" value="specific">
              指定剧目
            </TabsTrigger>
          </TabsList>
          <TabsContent value="specific" className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="pdd-repair-titles" className="font-medium">
                剧名清单
              </label>
              <span className="text-muted-foreground tabular-nums" aria-live="polite">
                共 {dramas.length} 部{duplicates > 0 && "，已去重 " + duplicates + " 条"}
              </span>
            </div>
            <Textarea
              id="pdd-repair-titles"
              className="h-28 resize-y field-sizing-fixed leading-5 md:text-sm"
              placeholder={"每行一个完整剧名，例如\n云起长安\n星河入梦"}
              value={titles}
              onChange={(e) => setTitles(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              每行一部，按作品名称识别集号，自动筛选问题集。
            </p>
          </TabsContent>
          <TabsContent value="auto" className="text-xs text-muted-foreground">
            {step === "handoff"
              ? "交接齐后，审核失败的剧会先备齐全集，再删除原剧并重新建剧绑定。其他剧批量补传。任一集未完成，整剧暂停。"
              : "只处理当前一部，完成后停止。"}
          </TabsContent>
        </Tabs>
        <div className="space-y-2">
          <h3 className="text-xs font-medium">指令预览</h3>
          <p className="max-h-[clamp(5rem,calc(90vh-27rem),12rem)] overflow-y-auto select-text whitespace-pre-line break-words rounded-lg border bg-muted/30 px-3 py-2.5 text-sm leading-6">
            {hint || prompt}
          </p>
        </div>
        <div className="sticky -bottom-4 -mx-4 -mb-4 flex items-center justify-between gap-3 bg-popover px-4 pb-4 pt-1">
          <span className="text-xs text-muted-foreground">复制后不会自动执行</span>
          <Button size="sm" disabled={!!hint || (!accounts && !error)} onClick={() => void copy()}>
            {copied === prompt ? (
              <>
                <CheckIcon />
                已复制
              </>
            ) : (
              <>
                <CopyIcon />
                复制指令
              </>
            )}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
