import { StatusTag } from "@/components/ui/status-tag";
import { useEffect, useRef, useState } from "react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { OverflowText } from "@/components/ui/overflow-text";
import { LoginStatus } from "@/pages/shared/collection-login-status";
import { Button } from "@/components/ui/button";
import { Dialog, DialogTitle, DialogDescription, DialogContent } from "@/components/ui/dialog";
import { RefreshIcon, UserSearchIcon, InfoIcon, LoaderIcon } from "@/components/ui/solar-icons";
import { toast } from "@/components/ui/notifications";
import { StateView } from "@/components/ui/state-view";
import { episodesService as api, type RepairAccount } from "@/platforms/pinduoduo-drama/episodes";
import { RepairBrowserButton } from "./repair-browser";

export function RepairAccounts() {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<RepairAccount[]>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState("");
  const refreshStatus = useRef<() => void>(() => {});
  const [error, setError] = useState("");
  const [syncError, setSyncError] = useState("");
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    let checking = false;
    let pending = false;
    let initial = true;
    let timer: ReturnType<typeof setTimeout>;
    setRows(undefined);
    setError("");
    setSyncError("");
    const sync = async () => {
      if (disposed) return;
      if (checking) {
        pending = true;
        return;
      }
      clearTimeout(timer);
      checking = true;
      let delay = 10000;
      try {
        const data = await api.accounts(!initial);
        if (disposed) return;
        initial = false;
        if (data.some((row) => row.active)) delay = 2500;
        setRows(data);
        setSyncError("");
      } catch (e) {
        if (!disposed) {
          setSyncError(String(e));
          // Preserve the last known account state when status polling fails.
        }
      } finally {
        checking = false;
        if (!disposed) {
          timer = setTimeout(sync, pending ? 0 : delay);
          pending = false;
        }
      }
    };
    refreshStatus.current = sync;
    void sync();
    window.addEventListener("focus", sync);
    return () => {
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener("focus", sync);
      refreshStatus.current = () => {};
    };
  }, [open, refresh]);
  async function act(account: RepairAccount, check: boolean) {
    const key = account.accountKey;
    setBusy(key);
    setError("");
    try {
      if (check) {
        const verified = await api.checkLogin(key);
        toast.success(verified.creatorName + " 已通过账号和上传权限检查");
      } else {
        await api.login(key);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
      refreshStatus.current();
    }
  }
  return (
    <>
      <Button size="sm" variant="outline" className="text-xs" title="改剧账号" onClick={() => setOpen(true)}>
        <UserSearchIcon />
        <span>账号</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
          <header className="flex shrink-0 items-center gap-2 px-5 py-3 pr-12">
            <DialogTitle>改剧账号</DialogTitle>
            {rows && (
              <span className="text-xs tabular-nums text-muted-foreground">
                共 {rows.length} 个
              </span>
            )}
            <Button
              className="ml-auto text-xs text-muted-foreground"
              size="sm"
              variant="ghost"
              disabled={!!busy || (!rows && !syncError)}
              onClick={() => setRefresh((n) => n + 1)}
            >
              <RefreshIcon />
              刷新状态
            </Button>
          </header>
          {!rows && !syncError && (
            <StateView variant="loading" size="compact" title="正在读取账号" />
          )}
          {rows?.length === 0 && (
            <StateView
              variant="account"
              size="compact"
              title="暂无可用账号"
              description="请先在后台添加并启用拼多多账号。"
            />
          )}
          {!!rows?.length && (
            <Table
              containerClassName="min-h-0 overflow-auto border-t"
              className="min-w-[540px] table-fixed"
            >
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-5">机构账号</TableHead>
                  <TableHead className="w-[21%]">达人</TableHead>
                  <TableHead className="w-28">登录状态</TableHead>
                  <TableHead className="w-44 pr-5 text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => {
                  const checking = busy === row.accountKey;
                  const loginLabel =
                    row.state === "verification-required"
                      ? "去验证"
                      : row.state === "login-required" || row.state === "not-logged-in"
                        ? "登录"
                      : row.active || row.state === "last-logged-in"
                        ? "打开"
                        : "登录";
                  return (
                    <TableRow key={row.accountKey}>
                      <TableCell className="max-w-0 pl-5 py-3">
                        <OverflowText className="font-medium text-sm leading-5">
                          {row.name}
                        </OverflowText>
                        <p className="mt-0.5 text-muted-foreground tabular-nums">{row.phone}</p>
                      </TableCell>
                      <TableCell className="max-w-0 truncate">
                        {row.creatorName || "未指定"}
                      </TableCell>
                      <TableCell>
                        {checking ? (
                          <StatusTag tone="active">
                            <LoaderIcon className="size-3.5 animate-spin" />
                            处理中
                          </StatusTag>
                        ) : (
                          <LoginStatus state={row.state} tone={row.loginExpired ? "error" : undefined} label={row.loginExpired ? "登录失效" : undefined}
                            hint={["login-required", "not-logged-in", "verification-required"].includes(row.state)
                              ? "该账号任务已暂停。完成登录或验证后，点击「检查账号」恢复。" : undefined} />
                        )}
                      </TableCell>
                      <TableCell className="pr-5">
                        <div className="flex items-center justify-end gap-2">
                          <RepairBrowserButton accountKey={row.accountKey} />
                          <Button
                            variant="ghost"
                            size="sm"
                            className="w-14"
                            title={"打开" + row.name + "的登录窗口"}
                            disabled={!!busy}
                            onClick={() => void act(row, false)}
                          >
                            {loginLabel}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!!busy}
                            onClick={() => void act(row, true)}
                          >
                            检查账号
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
          <footer className="flex items-start gap-2 border-t bg-muted/30 px-5 py-3">
            <InfoIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <DialogDescription
              className="text-xs leading-5"
              role={error || syncError ? "alert" : "status"}
            >
              {error || syncError ? (
                <span className="break-all text-destructive">{error || syncError}</span>
              ) : (
                "登录失效时暂停该账号任务。重新登录后点击「检查账号」，通过后自动继续。"
              )}
            </DialogDescription>
          </footer>
        </DialogContent>
      </Dialog>
    </>
  );
}
