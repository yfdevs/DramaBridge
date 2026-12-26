import { StatusTag } from "@/components/ui/status-tag";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { runCollectionBatch } from "@/platforms/shared/collection-batch";
import { Checkbox } from "@/components/ui/checkbox";
import { OverflowText } from "@/components/ui/overflow-text";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader,
  DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/notifications";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { StateView } from "@/components/ui/state-view";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { WorkspaceActions } from "@/components/workspace-toolbar";
import type { PlatformId, PlatformNavigationItem } from "@/config/navigation";
import { collectionAccounts, supportsPlaybackDays, type PlaybackDays, type CollectionAccount, type CollectionResult } from "@/platforms/shared/collection-accounts";
import { collectKuaishouAccount } from "@/platforms/kuaishou-drama/service";
import { collectIqiyiAccount, exportIqiyiCollection } from "@/platforms/iqiyi-drama/service";
import { collectDouyinAccount } from "@/platforms/douyin-drama/service";
import { collectQqAccount } from "@/platforms/qq-drama/service";
import { collectWeiboAccount } from "@/platforms/weibo-drama/service";
import { collectHuolongAccount } from "@/platforms/tencent-huolong-drama/service";
import { collectPinduoduoAccount } from "@/platforms/pinduoduo-drama/service";
import { collectBaiduAccount } from "@/platforms/baidu-drama/service";
import { collectTaobaoAccount } from "@/platforms/taobao-drama/service";
import { collectionSchedule, collectionSchedules } from "@/platforms/shared/collection-schedules";
import { managementTableClass } from "./management-layout";
import { ManagementTableSkeleton } from "./management-skeleton";
import { FilterSearchField, FilterToolbar } from "@/components/filter-controls";
import { ListFilterMenu, type ListFilterGroup } from "@/components/list-filter-menu";
import { LoginStatus, loginLabels } from "./collection-login-status";
import { useCollectionLoginStates } from "./use-collection-login-states";

function collector(platform: PlatformId) {
  switch (platform) {
    case "douyin-drama": return { run: collectDouyinAccount, hint: "采集漫剧列表、抖音当前累计和两端区间新增播放量。红果逐部查询，可能需要几分钟" };
    case "qq-drama": return { run: collectQqAccount, hint: "采集全部 QQ 漫剧和所选周期的有效播放量" };
    case "weibo-drama": return { run: collectWeiboAccount, hint: "采集全部微博合集和数据中心的分剧播放量，包含所有发布账号" };
    case "tencent-huolong-drama": return { run: collectHuolongAccount, hint: "采集全部专辑及专辑播放量，自动等待站内信导出通知，可能需要几分钟" };
    case "taobao-drama": return { run: collectTaobaoAccount, hint: "登录后可手动采集合集列表和所选周期的合集内容查看次数" };
    case "pinduoduo-drama": return { run: collectPinduoduoAccount, hint: "按签约主播采集短剧列表，按机构采集累计有效播放量，上架情况由后端判断" };
    case "baidu-drama": return { run: collectBaiduAccount, hint: "登录后可手动采集短剧列表和免费漫剧累计获利播放量" };
    case "iqiyi-drama": return { run: collectIqiyiAccount, hint: "登录后可手动采集漫剧列表和累计播放量" };
    case "kuaishou-drama": return { run: collectKuaishouAccount, hint: "登录后可手动采集短剧列表和所选周期的播放量" };
  }
}

function accountIdHint(platform: PlatformId) {
  switch (platform) {
    case "tiktok-drama": return "填写 default 可与当前实例共用登录状态。";
    case "pinduoduo-drama": return "填写实例使用的手机号，即可共用登录状态。";
    case "youtube-drama": return "填写已绑定频道的账号 ID，可共用该频道的浏览器登录状态。";
    default: return "填写与实例相同的账号 ID，即可共用登录状态。";
  }
}

type AccountActionsProps = {
  platform: PlatformNavigationItem;
  onChange: (accounts: CollectionAccount[]) => void;
};

const customSchedule = { label: "自定义", detail: "自定义", cron: "0 0 * * *" };

function AccountDialog({ platform, account, disabled, onChange }: AccountActionsProps & {
  account?: CollectionAccount;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [accountId, setAccountId] = useState("");
  const [accountName, setAccountName] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const [schedule, setSchedule] = useState(collectionSchedules[0]);
  const [playbackDays, setPlaybackDays] = useState<PlaybackDays>(7);
  const [expression, setExpression] = useState(customSchedule.cron);
  const custom = schedule.label === customSchedule.label;
  const existingSchedule = account?.customCron ? customSchedule : account && collectionSchedule(account.cron, account.intervalDays);
  const legacySchedule = account && !existingSchedule
    ? { label: "原频率", detail: "原频率", cron: account.cron }
    : undefined;
  const schedules = [...collectionSchedules, customSchedule, ...(legacySchedule ? [legacySchedule] : [])];
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const canSave = !saving && Boolean(accountId.trim() && accountName.trim());

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError("");
    try {
      const settings = {
        accountName,
        ...(custom ? { cron: expression, customCron: true as const } : { cron: schedule.cron, intervalDays: schedule.intervalDays }),
        ...(supportsPlaybackDays(platform.id) ? { playbackDays } : {}),
      };
      onChange(account
        ? await collectionAccounts.update(platform.id, account.accountId, settings)
        : await collectionAccounts.add(platform.id, { accountId, ...settings }));
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败，请重试");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={next => {
      if (saving) return;
      if (next) {
        setAccountId(account?.accountId ?? "");
        setAccountName(account?.accountName ?? "");
        setPlaybackDays(account?.playbackDays ?? 7);
        setExpression(account?.customCron && account.cron ? account.cron : customSchedule.cron);
        setSchedule(existingSchedule ?? legacySchedule ?? collectionSchedules[0]);
        setError("");
      }
      setOpen(next);
    }}>
      {account
        ? <DialogTrigger render={<Button size="xs" variant="outline" disabled={disabled} />}>编辑</DialogTrigger>
        : <DialogTrigger render={<Button size="sm" className="min-w-14" />}>添加</DialogTrigger>}
      {/* Transforms would anchor the app's fixed notifications over the save button. */}
      <DialogContent className="inset-0 m-auto h-fit max-h-[calc(100dvh-2rem)] overflow-y-auto translate-none sm:max-w-md" showCloseButton={!saving}
        initialFocus={account ? nameInput : undefined}>
        <DialogHeader>
          <DialogTitle>{account ? "编辑采集账号" : "添加采集账号"}</DialogTitle>
          <DialogDescription className="flex items-center gap-1.5 text-xs">
            <img src={platform.logoSrc} alt="" className="size-4 rounded-sm object-contain" />
            {platform.title}
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={submit} autoComplete="off">
          <Field>
            <FieldLabel htmlFor="collection-account-id">账号 ID</FieldLabel>
            <Input
              id="collection-account-id" required disabled={saving} readOnly={Boolean(account)} spellCheck={false}
              className="read-only:bg-muted read-only:text-muted-foreground"
              aria-describedby="collection-account-id-hint"
              value={accountId} onChange={event => { setAccountId(event.target.value); setError(""); }}
            />
            <FieldDescription id="collection-account-id-hint" className="text-xs">
              {account ? "账号 ID 用于关联登录状态，无法修改。" : accountIdHint(platform.id)}
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="collection-account-name">账号名称</FieldLabel>
            <Input
              id="collection-account-name" ref={nameInput} required disabled={saving}
              value={accountName} onChange={event => { setAccountName(event.target.value); setError(""); }}
            />
          </Field>
          {supportsPlaybackDays(platform.id) && (
            <fieldset className="grid gap-2">
              <legend className="mb-2 text-sm font-medium">播放量统计周期</legend>
              <RadioGroup aria-label="播放量统计周期" disabled={saving} className="flex gap-6"
                value={String(playbackDays)} onValueChange={value => setPlaybackDays(value === "1" ? 1 : 7)}>
                <label className="flex cursor-pointer items-center gap-2 text-sm"><RadioGroupItem value="7" />近 7 天</label>
                <label className="flex cursor-pointer items-center gap-2 text-sm"><RadioGroupItem value="1" />昨天</label>
              </RadioGroup>
              <p className="text-xs text-muted-foreground">
                {platform.id === "douyin-drama"
                  ? "两端新增播放量截至共同最新完整日，可能早于昨天。抖音累计播放量不受影响。"
                  : platform.id === "taobao-drama"
                    ? "淘宝若尚未更新到昨天，以最新完整数据日为准。"
                    : "按北京时间统计，近 7 天包含昨天，不含今天。"}
              </p>
            </fieldset>
          )}
          <fieldset className="grid gap-2">
            <legend className="mb-2 text-sm font-medium">采集频率</legend>
            <RadioGroup
              aria-label="采集频率"
              value={schedule.label}
              onValueChange={value => {
                const next = schedules.find(item => item.label === value);
                if (next) { setSchedule(next); setError(""); }
              }}
              disabled={saving}
              className="flex flex-wrap justify-between gap-x-3 gap-y-2.5"
            >
              {schedules.map(option => (
                <label key={option.label} className="flex cursor-pointer items-center gap-2 text-sm">
                  <RadioGroupItem value={option.label} />
                  {option.label}
                </label>
              ))}
            </RadioGroup>
            {custom && (
              <Field>
                <FieldLabel htmlFor="collection-cron">Cron 表达式</FieldLabel>
                <Input id="collection-cron" required maxLength={128} spellCheck={false} disabled={saving}
                  className="font-mono" value={expression} aria-describedby="collection-cron-hint"
                  onChange={event => { setExpression(event.target.value); setError(""); }} />
                <FieldDescription id="collection-cron-hint" className="text-xs">
                  按分、时、日、月、星期填写。例如 <code>0 0 * * *</code> 表示每天零点。
                </FieldDescription>
              </Field>
            )}
            <p aria-live="polite" className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {schedule.cron ? (
                <>
                  <span>{schedule.intervalDays && (account?.anchorDate ? `从 ${account.anchorDate} 起` : "从保存日起")}{schedule.detail}</span>
                  {!custom && <span>Cron <code className="select-text">{schedule.cron}</code></span>}
                  <span>{collector(platform.id) && schedule.label !== "原频率" ? "应用运行时按本机时间执行" : "暂不自动执行"}</span>
                </>
              ) : collector(platform.id)?.hint ?? "仅保存账号，手动采集暂未开放"}
            </p>
          </fieldset>
          {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>取消</DialogClose>
            <Button type="submit" disabled={!canSave}>{saving ? "保存中…" : "保存"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteAccounts({ platform, targets, batch, disabled, onChange }: AccountActionsProps & {
  targets: CollectionAccount[];
  batch?: boolean;
  disabled: boolean;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const remove = async () => {
    if (deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      onChange(batch
        ? await collectionAccounts.deleteMany(platform.id, targets.map(item => item.accountId))
        : await collectionAccounts.delete(platform.id, targets[0].accountId));
      setConfirmDelete(false);
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : "删除失败，请重试");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <AlertDialog open={confirmDelete} onOpenChange={next => {
      if (deleting) return;
      setDeleteError("");
      setConfirmDelete(next);
    }}>
      <AlertDialogTrigger render={<Button size={batch ? "sm" : "xs"} variant="destructive" disabled={disabled} />}>
        {batch ? "批量删除" : "删除"}
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{batch ? `删除所选的 ${targets.length} 个采集账号？` : "删除采集账号？"}</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="mb-2 block max-h-[40vh] overflow-y-auto">
              {targets.map(account => (
                <span key={account.accountId} className="flex flex-wrap items-baseline gap-x-2 py-0.5">
                  <span className="break-all font-medium text-foreground">{platform.title} · {account.accountName}</span>
                  <span className="break-all text-xs tabular-nums">ID {account.accountId}</span>
                </span>
              ))}
            </span>
            仅从采集列表中移除，实例账号和登录状态会保留。
          </AlertDialogDescription>
        </AlertDialogHeader>
        {deleteError && <p role="alert" className="text-sm text-destructive">{deleteError}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={deleting} onClick={() => void remove()}>
            {deleting ? "删除中…" : "确认删除"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function collectionTime(timestamp: number) {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function CollectionStatus({ available, step, result }: { available: boolean; step?: string; result?: CollectionResult }) {
  if (!available) return <StatusTag tone="neutral">暂未开放</StatusTag>;
  if (step) return (
    <StatusTag tone={["排队中…", "待登录", "待验证"].includes(step) ? "waiting" : "active"}
      className="tabular-nums" aria-live="polite" aria-atomic="true">
      <OverflowText className="motion-safe:animate-pulse">{step}</OverflowText>
    </StatusTag>
  );
  if (!result) return <StatusTag tone="waiting">待采集</StatusTag>;
  const success = result.outcome === "success";
  const skipped = result.outcome === "skipped";
  return (
    <Tooltip>
      <TooltipTrigger render={<StatusTag tabIndex={0} tone={success ? "success" : skipped ? "waiting" : "error"} className="cursor-help" />}>
        {success ? "采集成功" : skipped ? "已跳过" : "采集失败"}
      </TooltipTrigger>
      <TooltipContent className="max-w-sm flex-col items-start whitespace-normal break-words">
        <span>{collectionTime(result.finishedAt)}{!success && `　${result.stage}`}</span>
        {result.message && <span>{result.message}</span>}
        <span>采集编号 {result.runId}</span>
      </TooltipContent>
    </Tooltip>
  );
}

export function CollectionAccountsPage({ platform }: { platform: PlatformNavigationItem }) {
  const hasPeriod = supportsPlaybackDays(platform.id);
  const [accounts, setAccounts] = useState<CollectionAccount[]>();
  const login = useCollectionLoginStates(platform.id, accounts);
  const [selected, setSelected] = useState(new Set<string>());
  const [activity, updateActivity] = useState(new Map<string, string>());
  const [batchProgress, setBatchProgress] = useState("");
  const collection = collector(platform.id);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<Record<string, string[]>>({});
  const rows = (accounts ?? []).map(account => {
    const id = account.accountId;
    const local = activity.get(id);
    const opening = local === "opening";
    const progress = login.progress.get(id) ?? (opening ? undefined : local === "exporting" ? "准备导出" : local);
    const result = login.results.get(id);
    const frequency = collectionSchedule(account.cron, account.intervalDays)?.detail
      ?? (account.cron === "0 0 * * *" ? "每天 00:00" : account.cron ?? "仅手动");
    const fields = {
      login: login.states.get(id) ?? "checking",
      collection: progress ? "running" : result?.outcome ?? "pending",
      frequency,
      period: account.playbackDays === 1 ? "昨天" : "近 7 天",
    };
    return { account, local, opening, progress, result, fields };
  });
  function group(key: keyof typeof rows[number]["fields"], label: string, labels: Record<string, string>): ListFilterGroup {
    const counts = new Map<string, number>();
    for (const { fields } of rows) counts.set(fields[key], (counts.get(fields[key]) ?? 0) + 1);
    return {
      key, label, searchable: key === "frequency", defaultValue: "", values: filters[key] ?? [],
      onValuesChange: values => {
        setFilters(previous => ({ ...previous, [key]: values }));
        if (!batchProgress) setSelected(new Set());
      },
      options: [
        { value: "", label: "全部", count: rows.length },
        ...Object.entries(labels).map(([value, label]) => ({ value, label, count: counts.get(value) ?? 0 })),
      ],
    };
  }
  const frequencies = new Set([...rows.map(row => row.fields.frequency), ...(filters.frequency ?? [])]);
  const groups = [
    group("login", "登录状态", Object.fromEntries(Object.entries(loginLabels).map(([key, item]) => [key, item.label]))),
    ...(collection ? [group("collection", "采集状态", {
      pending: "待采集", running: "采集中", success: "采集成功", failed: "采集失败", skipped: "已跳过",
    })] : []),
    group("frequency", "采集频率", Object.fromEntries([...frequencies].map(label => [label, label]))),
    ...(hasPeriod ? [group("period", "统计周期", { "昨天": "昨天", "近 7 天": "近 7 天" })] : []),
  ];
  const keyword = query.trim().toLowerCase();
  const visible = rows.filter(({ account, fields }) =>
    `${account.accountName} ${account.accountId}`.toLowerCase().includes(keyword) &&
    Object.entries(fields).every(([key, value]) => !filters[key]?.length || filters[key].includes(value)));
  const targets = visible.filter(({ account }) => selected.has(account.accountId)).map(row => row.account);
  const allSelected = targets.length > 0 && targets.length === visible.length;
  const busy = Boolean(batchProgress) || targets.some(item => activity.has(item.accountId) || login.progress.has(item.accountId));
  const setActivity = (id: string, value?: string) => {
    updateActivity(previous => {
      const next = new Map(previous);
      if (value) next.set(id, value);
      else next.delete(id);
      return next;
    });
  };
  useEffect(() => {
    if (accounts) setSelected(previous => new Set(accounts.filter(item => previous.has(item.accountId)).map(item => item.accountId)));
  }, [accounts]);

  const openLogin = async (account: CollectionAccount) => {
    setActivity(account.accountId, "opening");
    try {
      await collectionAccounts.login(platform.id, account.accountId);
      login.opened(account.accountId);
    } catch (cause) {
      toast.error("无法打开登录窗口", { description: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setActivity(account.accountId);
    }
  };
  const exportJson = async ({ accountId }: CollectionAccount) => {
    setActivity(accountId, "exporting");
    try {
      const result = await exportIqiyiCollection(accountId);
      if (result) toast.success(`已导出 ${result.dramaCount} 部漫剧和 ${result.playbackCount} 条播放量记录`, {
        description: result.filePath,
      });
    } catch (cause) {
      toast.error("导出 JSON 失败", { description: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setActivity(accountId);
    }
  };
  const collect = async (account: CollectionAccount, batch = false) => {
    if (!collection) return false;
    setActivity(account.accountId, "准备采集");
    try {
      const result = await collection.run(account.accountId);
      if (batch) return true;
      const range = "startDate" in result
        ? result.startDate === result.endDate ? result.endDate : `${result.startDate} 至 ${result.endDate}`
        : "";
      if ("seriesCount" in result) {
        toast.success(`${account.accountName} 已导入 ${result.seriesCount} 部微博合集`, {
          description: `截至 ${result.asOfDate}，已导入 ${result.playbackCount} 条分剧播放量记录`,
        });
      } else if ("albumCount" in result) {
        toast.success(`${account.accountName} 已导入 ${result.albumCount} 个专辑和 ${result.playbackCount} 条播放量记录`);
      } else if ("onlineCount" in result) {
        toast.success(`${account.accountName} 已导入 ${result.dramaCount} 个合集，其中 ${result.onlineCount} 个已上架`, {
          description: `${range}，已导入 ${result.playbackCount} 条合集详情`,
        });
      } else if ("platform" in result && result.platform === "douyin-drama") {
        toast.success(`${account.accountName} 已导入 ${result.dramaCount} 部漫剧`, {
          description: `抖音 ${result.douyinCount} 条，红果 ${result.hongguoCount} 条。新增统计区间为 ${range}`,
        });
      } else if ("platform" in result) {
        toast.success(`${account.accountName} 已导入 ${result.dramaCount} 部 QQ 漫剧`, {
          description: `${range}，已导入 ${result.playbackCount} 条有效播放量记录`,
        });
      } else if ("collectedOn" in result && "creatorCount" in result) {
        toast.success(`${account.accountName} 已导入 ${result.creatorCount} 位主播的 ${result.dramaCount} 部短剧`, {
          description: `已导入 ${result.playbackCount} 条累计有效播放量记录`,
        });
      } else if ("collectedOn" in result) {
        toast.success(`${account.accountName} 已导入 ${result.dramaCount} 部短剧`, {
          description: `已导入 ${result.playbackCount} 条漫剧累计获利播放量记录`,
        });
      } else if ("asOfDate" in result) {
        toast.success(`${account.accountName} 已导入 ${result.dramaCount} 个漫剧项目`, {
          description: `截至 ${result.asOfDate}，已导入 ${result.playbackCount} 条累计播放量记录`,
        });
      } else {
        toast.success(`${account.accountName} 已导入 ${result.dramaCount} 部短剧`, {
          description: `${range} 共播放 ${result.playCount} 次`,
        });
      }
      return true;
    } catch (cause) {
      toast.error(`${platform.title} ${account.accountName} 采集失败`, { description: cause instanceof Error ? cause.message : String(cause) });
      return false;
    } finally {
      setActivity(account.accountId);
    }
  };

  const collectSelected = async () => {
    if (!collection || busy || !targets.length) return;
    const failed = new Set<string>();
    let finished = 0;
    updateActivity(previous => {
      const next = new Map(previous);
      for (const item of targets) next.set(item.accountId, "排队中…");
      return next;
    });
    setBatchProgress(`已完成 0/${targets.length}`);
    await runCollectionBatch(targets, async account => {
      if (!await collect(account, true)) failed.add(account.accountId);
      setBatchProgress(`已完成 ${++finished}/${targets.length}`);
    });
    setSelected(failed);
    setBatchProgress("");
    if (failed.size) {
      toast.warning(`采集成功 ${targets.length - failed.size} 个，失败 ${failed.size} 个`, {
        description: "失败的账号已保留勾选，可重新采集。",
      });
    } else {
      toast.success(`已完成 ${targets.length} 个账号的采集`);
    }
  };

  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => collectionAccounts.onChange(platform.id, () => setAttempt(value => value + 1)), [platform.id]);
  useEffect(() => {
    let disposed = false;
    setLoadError("");
    void collectionAccounts.list(platform.id).then(items => {
      if (!disposed) setAccounts(items);
    }).catch(cause => {
      if (!disposed) setLoadError(cause instanceof Error ? cause.message : "读取采集账号失败");
    });
    return () => { disposed = true; };
  }, [platform.id, attempt]);

  return (
    <main className={`${managementTableClass} h-full`} aria-label={`${platform.title}采集账号`}>
      <WorkspaceActions label="采集账号操作">
        {accounts && <>
          {batchProgress && <span role="status" className="text-xs tabular-nums">{batchProgress}</span>}
          {targets.length > 0 && !batchProgress && !loadError && <>
            <span role="status" className="text-xs tabular-nums">已选 {targets.length} 个</span>
            {collection && <Button size="sm" disabled={busy} onClick={() => void collectSelected()}>
              批量手动采集
            </Button>}
            <DeleteAccounts platform={platform} batch targets={targets} disabled={busy} onChange={setAccounts} />
            <Button size="sm" variant="ghost" disabled={Boolean(batchProgress)} onClick={() => setSelected(new Set())}>取消选择</Button>
          </>}
          {collection && !batchProgress && !targets.length && (
            <Button size="sm" variant="outline" title="打开最近三天的采集请求 JSON 和 cURL"
              onClick={() => void collectionAccounts.openReports(platform.id).catch(error =>
                toast.error("无法打开采集请求目录", { description: String(error) }))}>
              上报记录
            </Button>
          )}
          <AccountDialog platform={platform} onChange={setAccounts} />
        </>}
      </WorkspaceActions>
      <FilterToolbar label="采集账号筛选" className="shrink-0 border-b pl-2.5 pr-4 py-1.5">
        <ListFilterMenu label="筛选采集账号" groups={groups} />
        <FilterSearchField label="搜索采集账号" placeholder="搜索账号名称或 ID" value={query}
          onChange={value => { setQuery(value); if (!batchProgress) setSelected(new Set()); }} />
        <span className="ml-auto text-xs tabular-nums text-muted-foreground">
          {accounts && !loadError && `显示 ${visible.length} / ${accounts.length} 个账号`}
        </span>
      </FilterToolbar>
      <Table aria-label="采集账号列表" className={hasPeriod || platform.id === "iqiyi-drama" ? "min-w-[1024px] table-fixed" : "min-w-[944px] table-fixed"} stickyActions>
        <TableHeader>
          <TableRow>
            <TableHead className="w-35">
              <div className="flex items-center gap-3">
                <Checkbox aria-label="全选采集账号" checked={allSelected}
                  indeterminate={targets.length > 0 && !allSelected}
                  disabled={!visible.length || Boolean(batchProgress || loadError)}
                  onCheckedChange={() => setSelected(new Set(allSelected ? [] : visible.map(row => row.account.accountId)))} />
                账号 ID
              </div>
            </TableHead>
            <TableHead>账号名称</TableHead>
            <TableHead className="w-28">采集频率</TableHead>
            {hasPeriod && <TableHead className="w-19">统计周期</TableHead>}
            <TableHead className="w-28">登录状态</TableHead>
            <TableHead className="w-36">采集状态</TableHead>
            <TableHead className="w-36" title="最近一次全部上报成功的本机时间">上次采集</TableHead>
            <TableHead className={platform.id === "iqiyi-drama" ? "w-80" : "w-58"}>操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {loadError ? (
            <TableRow>
              <TableCell colSpan={hasPeriod ? 8 : 7}>
                <StateView variant="error" title="读取采集账号失败" description={loadError}
                  action={<Button size="sm" variant="outline" onClick={() => setAttempt(n => n + 1)}>重试</Button>} />
              </TableCell>
            </TableRow>
          ) : !accounts ? (
            <ManagementTableSkeleton columns={["w-24", "w-24", "w-24", ...(hasPeriod ? ["w-16"] : []), "w-16", "w-20", "w-28", "w-48"]} />
          ) : !accounts.length ? (
            <TableRow>
              <TableCell colSpan={hasPeriod ? 8 : 7}><StateView variant="account" title="暂无采集账号" /></TableCell>
            </TableRow>
          ) : !visible.length ? (
            <TableRow>
              <TableCell colSpan={hasPeriod ? 8 : 7}>
                <StateView variant="search" title="没有匹配的采集账号" action={
                  <Button size="sm" variant="outline" onClick={() => {
                    setQuery(""); setFilters({}); if (!batchProgress) setSelected(new Set());
                  }}>清除筛选</Button>
                } />
              </TableCell>
            </TableRow>
          ) : visible.map(({ account, local, opening, progress, result, fields }) => {
            const checked = selected.has(account.accountId);
            const disabled = Boolean(opening || progress || (checked && batchProgress));
            return (
              <TableRow key={account.accountId} data-state={checked ? "selected" : undefined}>
                <TableCell>
                  <div className="flex items-center gap-3">
                    <Checkbox aria-label={`选择账号 ${account.accountName} ${account.accountId}`}
                      checked={checked} disabled={Boolean(batchProgress)}
                      onCheckedChange={value => {
                        const next = new Set(selected);
                        if (value) next.add(account.accountId);
                        else next.delete(account.accountId);
                        setSelected(next);
                      }} />
                    <OverflowText className="min-w-0 truncate select-text tabular-nums">{account.accountId}</OverflowText>
                  </div>
                </TableCell>
                <TableCell className="truncate select-text">{account.accountName}</TableCell>
                <TableCell>
                  {account.cron ? (
                    <Tooltip>
                      <TooltipTrigger render={<span className="cursor-help" tabIndex={0} />}>
                        {fields.frequency}
                      </TooltipTrigger>
                      <TooltipContent className="flex-wrap">
                        {account.intervalDays && <span>从 {account.anchorDate} 起每 {account.intervalDays} 天</span>}
                        <span>Cron <code>{account.cron}</code>，{collector(platform.id) && (account.customCron || collectionSchedule(account.cron, account.intervalDays)) ? "应用运行时按本机时间执行" : "暂不自动执行"}</span>
                      </TooltipContent>
                    </Tooltip>
                  ) : "仅手动"}
                </TableCell>
                {hasPeriod && <TableCell>{fields.period}</TableCell>}
                <TableCell><LoginStatus state={login.states.get(account.accountId)} /></TableCell>
                <TableCell><CollectionStatus available={Boolean(collection)} step={progress} result={result} /></TableCell>
                <TableCell className="tabular-nums">
                  {result?.lastSuccessAt ? <time dateTime={new Date(result.lastSuccessAt).toISOString()} title="上次采集成功时间">
                    {collectionTime(result.lastSuccessAt)}
                  </time> : <span className="text-muted-foreground">—</span>}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1.5">
                    {collection ? (
                      <Button size="xs" variant="outline" disabled={disabled} onClick={() => void collect(account)}>
                        手动采集
                      </Button>
                    ) : <Tooltip>
                      <TooltipTrigger render={<span tabIndex={0} className="inline-flex" />}>
                        <Button size="xs" variant="outline" disabled>手动采集</Button>
                      </TooltipTrigger>
                      <TooltipContent>手动采集暂未开放</TooltipContent>
                    </Tooltip>}
                    {platform.id === "iqiyi-drama" && (
                      <Button size="xs" variant="outline" disabled={disabled} onClick={() => void exportJson(account)}>
                        {local === "exporting" ? "导出中…" : "导出 JSON"}
                      </Button>
                    )}
                    <Button size="xs" variant="outline" disabled={disabled} onClick={() => void openLogin(account)}>
                      {opening ? "打开中…" : "登录"}
                    </Button>
                    <AccountDialog platform={platform} account={account} disabled={disabled} onChange={setAccounts} />
                    <DeleteAccounts platform={platform} targets={[account]} disabled={disabled} onChange={setAccounts} />
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </main>
  );
}
