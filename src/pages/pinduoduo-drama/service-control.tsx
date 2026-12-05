import { Button } from "@/components/ui/button";
import { pinduoduoRepairService, type RepairQueueState } from "@/platforms/pinduoduo-drama/repair-service";
import { AccountSelection } from "@/pages/shared/account-selection";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ServiceControlButtonPage, useServiceControl } from "@/pages/shared/service-control";
import {
  type PinduoduoDramaServiceStatus,
  type PinduoduoDramaAccount,
  pinduoduoDramaService,
} from "@/platforms/pinduoduo-drama/service";

const initialStatus: PinduoduoDramaServiceStatus = {
  platform: "pinduoduo-drama",
  running: false,
  loginState: "unknown",
  manageUrl: "https://mcn.pinduoduo.com/home/shortplayManage",
  loginExpiredUrl: "https://mcn.pinduoduo.com/register",
  userDataDir: "",
  pid: null,
};

function successMessage(status: PinduoduoDramaServiceStatus) {
  return status.running ? "拼多多短剧已启动" : "拼多多短剧已停止";
}

export function PinduoduoDramaServiceControlPage() {
  const [queue, setQueue] = useState<RepairQueueState>();
  const [once, setOnce] = useState(false);
  const [queueBusy, setQueueBusy] = useState(false);
  const [queueError, setQueueError] = useState("");
  useEffect(() => {
    if (!window.ipcRenderer) return;
    let live = true;
    const refresh = async () => {
      try {
        const state = await pinduoduoRepairService.queueState();
        if (live) setQueue(state);
      } catch (error) { if (live) setQueueError(error instanceof Error ? error.message : String(error)); }
    };
    void refresh();
    const timer = window.setInterval(refresh, 3000);
    return () => { live = false; window.clearInterval(timer); };
  }, []);
  async function toggleQueue() {
    setQueueBusy(true);
    setQueueError("");
    try { setQueue(await (queue?.running ? pinduoduoRepairService.stopQueue() : pinduoduoRepairService.startQueue(once, selectedIds))); }
    catch (error) { setQueueError(error instanceof Error ? error.message : String(error)); }
    finally { setQueueBusy(false); }
  }
  const [accounts, setAccounts] = useState<PinduoduoDramaAccount[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(true);
  const [accountsError, setAccountsError] = useState("");
  const service = useMemo(() => ({ ...pinduoduoDramaService, start: () => pinduoduoDramaService.start(selectedIds) }), [selectedIds]);
  const { loading, pendingAction, status, toggleService } = useServiceControl({
    initialStatus,
    service,
    successMessage,
  });

  const loadAccounts = useCallback(async () => {
    setAccountsLoading(true);
    setAccountsError("");
    try {
      const result = await pinduoduoDramaService.listAccounts();
      setAccounts(result.accounts);
      setSelectedIds(result.selectedAccountIds.filter(id => result.accounts.some(account => account.accountId === id)));
    } catch (error) {
      setAccountsError(error instanceof Error ? error.message : String(error));
    } finally {
      setAccountsLoading(false);
    }
  }, []);
  useEffect(() => { void loadAccounts(); }, [loadAccounts]);

  return (
      <ServiceControlButtonPage

        loading={loading}
        pendingAction={pendingAction}
        running={status.running}
        startDisabled={accountsLoading || !!accountsError || selectedIds.length === 0}
        onToggle={() => void toggleService()}
        toolbarAction={<><label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={once} disabled={queueBusy || queue?.running} onChange={event => setOnce(event.target.checked)} />仅跑一条</label><Button size="sm" variant="outline" disabled={!queue || queueBusy || (!queue.running && !selectedIds.length)} onClick={() => void toggleQueue()}>
          {queue?.running ? "停止改剧" : "改剧"}
        </Button></>}
        additionalAction={<>
          {queue?.message && <p role="status" className="text-sm">{queue.message} · 已分析 {queue.completed} · 失败 {queue.failed}</p>}
          {queueError && <p role="alert" className="text-sm text-destructive">{queueError}</p>}
        </>}
        beforeBrowserInstances={
          <>
          <AccountSelection
            locked={loading || status.running}
            runtimes={(status.instances ?? []).map(instance => ({ accountId: instance.id, launched: instance.launched, loginState: instance.loginState }))}
            selection={{ accounts, selected: selectedIds, setSelected: setSelectedIds, fetching: accountsLoading, error: accountsError, refresh: loadAccounts }}
          />
          {Object.entries(status.accountErrors ?? {}).map(([name, error]) => (
            <p key={name} role="status" className="text-sm text-destructive">{name}：{error}</p>
          ))}
          </>
        }
      />
  );
}
