import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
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
import { collectionAccounts, type CollectionAccount } from "@/platforms/shared/collection-accounts";
import { collectKuaishouAccount } from "@/platforms/kuaishou-drama/service";
import { collectionSchedule, collectionSchedules } from "@/platforms/shared/collection-schedules";
import { managementTableClass } from "./management-layout";
import { ManagementTableSkeleton } from "./management-skeleton";
import { LoginStatus } from "./collection-login-status";
import { useCollectionLoginStates } from "./use-collection-login-states";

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

function AccountDialog({ platform, account, disabled, onChange }: AccountActionsProps & {
  account?: CollectionAccount;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [accountId, setAccountId] = useState("");
  const [accountName, setAccountName] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const [schedule, setSchedule] = useState(collectionSchedules[0]);
  const existingSchedule = account && collectionSchedule(account.cron, account.intervalDays);
  const legacySchedule = account && !existingSchedule
    ? { label: "原频率", detail: "原频率", cron: account.cron }
    : undefined;
  const schedules = legacySchedule ? [...collectionSchedules, legacySchedule] : collectionSchedules;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const canSave = !saving && Boolean(accountId.trim() && accountName.trim());

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError("");
    try {
      const settings = { accountName, cron: schedule.cron, intervalDays: schedule.intervalDays };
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
        setSchedule(existingSchedule ?? legacySchedule ?? collectionSchedules[0]);
        setError("");
      }
      setOpen(next);
    }}>
      {account
        ? <DialogTrigger render={<Button size="xs" variant="outline" disabled={disabled} />}>编辑</DialogTrigger>
        : <DialogTrigger render={<Button size="sm" className="min-w-14" />}>添加</DialogTrigger>}
      {/* Transforms would anchor the app's fixed notifications over the save button. */}
      <DialogContent className="inset-0 m-auto h-fit translate-none sm:max-w-md" showCloseButton={!saving}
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
            <p aria-live="polite" className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {schedule.cron ? (
                <>
                  <span>{schedule.intervalDays && (account?.anchorDate ? `从 ${account.anchorDate} 起` : "从保存日起")}{schedule.detail}</span>
                  <span>Cron <code className="select-text">{schedule.cron}</code></span>
                  <span>{platform.id === "kuaishou-drama" && schedule !== legacySchedule ? "应用运行时按本机时间执行" : "暂不自动执行"}</span>
                </>
              ) : platform.id === "kuaishou-drama" ? "登录后可手动采集短剧列表和近 7 个完整自然日的播放量" : "仅保存账号，手动采集暂未开放"}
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

function CollectionActions({ platform, account, onChange, onLogin }: AccountActionsProps & {
  account: CollectionAccount;
  onLogin: () => void;
}) {
  const [opening, setOpening] = useState(false);
  const [collecting, setCollecting] = useState(false);
  const collect = async () => {
    setCollecting(true);
    try {
      const result = await collectKuaishouAccount(account.accountId);
      toast.success(`${account.accountName} 已导入 ${result.dramaCount} 部短剧`, {
        description: `${result.startDate} 至 ${result.endDate} 共播放 ${result.playCount} 次`,
      });
    } catch (cause) {
      toast.error("快手采集失败", { description: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setCollecting(false);
    }
  };
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const login = async () => {
    if (opening) return;
    setOpening(true);
    try {
      await collectionAccounts.login(platform.id, account.accountId);
      onLogin();
    } catch (cause) {
      toast.error("无法打开登录窗口", { description: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setOpening(false);
    }
  };
  const remove = async () => {
    if (deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      onChange(await collectionAccounts.delete(platform.id, account.accountId));
      setConfirmDelete(false);
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : "删除失败，请重试");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="flex items-center gap-1.5">
      {platform.id === "kuaishou-drama" ? (
        <Button size="xs" variant="outline" disabled={collecting} onClick={() => void collect()}>
          {collecting ? "采集中…" : "手动采集"}
        </Button>
      ) : <Tooltip>
        <TooltipTrigger render={<span tabIndex={0} className="inline-flex" />}>
          <Button size="xs" variant="outline" disabled>手动采集</Button>
        </TooltipTrigger>
        <TooltipContent>手动采集暂未开放</TooltipContent>
      </Tooltip>}
      <Button size="xs" variant="outline" disabled={opening || collecting} onClick={() => void login()}>
        {opening ? "打开中…" : "登录"}
      </Button>
      <AccountDialog platform={platform} account={account} disabled={opening || collecting} onChange={onChange} />
      <AlertDialog open={confirmDelete} onOpenChange={next => {
        if (deleting) return;
        setDeleteError("");
        setConfirmDelete(next);
      }}>
        <AlertDialogTrigger render={<Button size="xs" variant="destructive" disabled={opening || collecting} />}>删除</AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除采集账号？</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="mb-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="max-w-full break-all font-medium text-foreground">{platform.title} · {account.accountName}</span>
                <span className="max-w-full break-all text-xs tabular-nums">ID {account.accountId}</span>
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
    </div>
  );
}

export function CollectionAccountsPage({ platform }: { platform: PlatformNavigationItem }) {
  const [accounts, setAccounts] = useState<CollectionAccount[]>();
  const login = useCollectionLoginStates(platform.id, accounts);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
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
          <span className="text-xs tabular-nums text-muted-foreground">共 {accounts.length} 个账号</span>
          <AccountDialog platform={platform} onChange={setAccounts} />
        </>}
      </WorkspaceActions>
      <Table aria-label="采集账号列表" className="min-w-[760px] table-fixed" stickyActions>
        <TableHeader>
          <TableRow>
            <TableHead>账号 ID</TableHead>
            <TableHead>账号名称</TableHead>
            <TableHead className="w-36">采集频率</TableHead>
            <TableHead className="w-28">登录状态</TableHead>
            <TableHead className="w-64">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {loadError ? (
            <TableRow>
              <TableCell colSpan={5}>
                <StateView variant="error" title="读取采集账号失败" description={loadError}
                  action={<Button size="sm" variant="outline" onClick={() => setAttempt(n => n + 1)}>重试</Button>} />
              </TableCell>
            </TableRow>
          ) : !accounts ? (
            <ManagementTableSkeleton columns={["w-28", "w-24", "w-24", "w-16", "w-48"]} />
          ) : !accounts.length ? (
            <TableRow>
              <TableCell colSpan={5}><StateView variant="account" title="暂无采集账号" /></TableCell>
            </TableRow>
          ) : accounts.map(account => (
            <TableRow key={account.accountId}>
              <TableCell className="truncate select-text tabular-nums">{account.accountId}</TableCell>
              <TableCell className="truncate select-text">{account.accountName}</TableCell>
              <TableCell>
                {account.cron ? (
                  <Tooltip>
                    <TooltipTrigger render={<span className="cursor-help" tabIndex={0} />}>
                      {collectionSchedule(account.cron, account.intervalDays)?.detail ?? account.cron}
                    </TooltipTrigger>
                    <TooltipContent className="flex-wrap">
                      {account.intervalDays && <span>从 {account.anchorDate} 起每 {account.intervalDays} 天</span>}
                      <span>Cron <code>{account.cron}</code>，{platform.id === "kuaishou-drama" && collectionSchedule(account.cron, account.intervalDays) ? "应用运行时按本机时间执行" : "暂不自动执行"}</span>
                    </TooltipContent>
                  </Tooltip>
                ) : "仅手动"}
              </TableCell>
              <TableCell><LoginStatus state={login.states.get(account.accountId)} /></TableCell>
              <TableCell>
                <CollectionActions platform={platform} account={account} onChange={setAccounts}
                  onLogin={() => login.opened(account.accountId)} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </main>
  );
}
