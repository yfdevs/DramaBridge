import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { StatusTag } from "@/components/ui/status-tag";
import { Checkbox } from "@/components/ui/checkbox";
import { WorkspaceActions } from "@/components/workspace-toolbar";
import { useNotification } from "@/hooks/use-notification";
import { FeishuTaskCard } from "@/pages/shared/feishu-task-monitor";
import { managementContentClass } from "@/pages/shared/management-layout";
import { ManagementListSkeleton } from "@/pages/shared/management-skeleton";
import { tiktokNetdiskService as service } from "@/platforms/tiktok-drama/netdisk-service";
import {
  tiktokRecreationModes,
  type TiktokRecreationMode,
  type TiktokRecreationWorkspace,
} from "@/platforms/tiktok-drama/recreation-types";

export function TiktokNetdiskTransferPage() {
  const [state, setState] = useState<TiktokRecreationWorkspace>();
  const [selected, setSelected] = useState<TiktokRecreationMode[]>(["100"]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useNotification(
    error || state?.modes["100"].error || state?.modes["60"].error,
    "error",
    "二创任务操作失败",
  );
  useEffect(() => {
    let alive = true;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const next = await service.workspace();
        if (alive) {
          setState(next);
          setError("");
        }
      } catch (reason) {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        pending = false;
      }
    };
    void refresh();
    const unsubscribe = service.onChanged(() => void refresh());
    const timer = setInterval(() => void refresh(), 2000);
    return () => {
      alive = false;
      unsubscribe();
      clearInterval(timer);
    };
  }, []);
  const action = async () => {
    setBusy(true);
    setError("");
    try {
      setState(await (state?.running ? service.pause() : service.start(selected)));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="flex h-full min-h-0 flex-col overflow-auto">
      <WorkspaceActions label="TikTok 二创操作">
        <StatusTag tone={state?.stopping ? "waiting" : state?.running ? "active" : "neutral"}>
          {state?.stopping ? "正在停止" : state?.running ? "运行中" : "未运行"}
        </StatusTag>
        <Button
          size="sm"
          disabled={!state || busy || state.stopping || (!state.running && !selected.length)}
          onClick={() => void action()}
        >
          {state?.stopping ? "正在停止…" : busy ? "处理中…" : state?.running ? "停止" : "开始"}
        </Button>
      </WorkspaceActions>
      <div className={managementContentClass}>
        <fieldset
          className="flex flex-wrap items-center gap-4 rounded-xl border border-border bg-card p-4"
          disabled={busy || state?.running || state?.stopping}
        >
          <legend className="px-1 text-sm font-medium">启动类型（可同时勾选）</legend>
          {tiktokRecreationModes.map((mode) => (
            <label key={mode} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={selected.includes(mode)}
                onCheckedChange={(checked) =>
                  setSelected((current) =>
                    checked ? [...current, mode] : current.filter((value) => value !== mode),
                  )
                }
              />
              {mode}%
            </label>
          ))}
        </fieldset>
        <p className="text-sm text-muted-foreground">
          两张表都填全剧集数。100% 转存全集，60% 取前 60% 并向上取整。
          60% 表需逐行选择语种，选好后才会转存，分享文件夹示例为「剧名-英语-60%」。
        </p>
        {!state ? (
          <ManagementListSkeleton label="正在读取二创进度" rows={2} />
        ) : (
          tiktokRecreationModes.map((mode) => (
            <section key={mode} className="space-y-3" aria-label={`${mode}% 二创任务`}>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-medium">{mode}% 二创</h2>
                  <StatusTag tone={state.modes[mode].stopping ? "waiting" : state.modes[mode].running ? "active" : "neutral"}>
                    {state.modes[mode].stopping
                      ? "正在停止"
                      : state.modes[mode].running
                        ? "运行中"
                        : "未运行"}
                  </StatusTag>
                  <span className="text-xs text-muted-foreground">
                    完成 {state.modes[mode].completed} · 失败 {state.modes[mode].failed}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    void service
                      .openTable(mode)
                      .catch((reason) =>
                        setError(reason instanceof Error ? reason.message : String(reason)),
                      );
                  }}
                >
                  打开 {mode}% Folio 表格
                </Button>
              </div>
              <FeishuTaskCard state={state.modes[mode]} />
            </section>
          ))
        )}
      </div>
    </main>
  );
}
