import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { BrowserIcon } from "@/components/ui/solar-icons";
import { toast } from "@/components/ui/notifications";
import { episodesService as api, type RepairBrowserState } from "@/platforms/pinduoduo-drama/episodes";

export function RepairBrowserButton({ accountKey, compact = false }: { accountKey?: string; compact?: boolean }) {
  const [state, setState] = useState<RepairBrowserState>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setState(undefined);
    if (!accountKey) return;
    let disposed = false;
    const refresh = async () => {
      try { const next = await api.browserVisibility(accountKey); if (!disposed) setState(next); }
      catch { if (!disposed) setState(undefined); }
    };
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 10000);
    return () => { disposed = true; clearInterval(timer); };
  }, [accountKey]);
  if (compact && (!state?.running || !state.supported || state.headless)) return null;
  const label = state?.visible ? "隐藏浏览器" : "显示浏览器";
  return <Button size="sm" variant="outline" className="text-xs" aria-label={label} disabled={busy || !accountKey || !state?.supported || state.headless}
    title={!accountKey ? "先运行改剧任务，或在改剧账号中选择窗口" : !state ? "正在读取浏览器状态" : !state.supported ? "浏览器窗口显示/隐藏目前仅支持 Windows" : state.headless ? "真正无头的实例需要停止后重新启动" : state.running ? `${label}，当前任务继续运行` : "浏览器未运行，仅设置下次启动的显隐偏好"}
    onClick={async event => {
      event.stopPropagation();
      if (!accountKey || !state) return;
      setBusy(true);
      try {
        const next = await api.browserVisibility(accountKey, !state.visible);
        setState(next);
        if (!next.running) toast.info(`已设置下次启动时${next.visible ? "显示" : "隐藏"}浏览器`);
      } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
      finally { setBusy(false); }
    }}>
    {compact && <BrowserIcon />}
    {busy ? "切换中" : compact ? (state?.visible ? "隐藏" : "显示") : label}
  </Button>;
}
