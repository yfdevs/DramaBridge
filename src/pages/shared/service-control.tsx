import { managementTableClass } from "@/pages/shared/management-layout";
import { WorkspaceActions } from "@/components/workspace-toolbar";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "@/components/ui/notifications";

import { Button } from "@/components/ui/button";

type RuntimeStatus = {
  running: boolean;
  serviceAction?: ServiceAction | null;
};
type ServiceAction = "start" | "stop" | "restart";

const GLOBAL_DIRECTORIES_REQUIRED_ERROR_CODE = "GLOBAL_APP_DIRECTORIES_REQUIRED";

function globalDirectoriesWarning(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const markerIndex = message.indexOf(GLOBAL_DIRECTORIES_REQUIRED_ERROR_CODE);
  if (markerIndex < 0) return null;

  return message
    .slice(markerIndex + GLOBAL_DIRECTORIES_REQUIRED_ERROR_CODE.length)
    .replace(/^\s*:\s*/, "")
    .trim();
}

type RuntimeService<TStatus extends RuntimeStatus> = {
  status: () => Promise<TStatus>;
  start: () => Promise<TStatus>;
  stop: () => Promise<TStatus>;
};

export function useServiceControl<TStatus extends RuntimeStatus>({
  initialStatus,
  service,
  successMessage,
}: {
  initialStatus: TStatus;
  service: RuntimeService<TStatus>;
  successMessage: (status: TStatus) => string;
}) {
  const [initialLoading, setInitialLoading] = useState(Boolean(window.ipcRenderer));
  const [status, setStatus] = useState<TStatus>(initialStatus);
  const [localAction, setPendingAction] = useState<ServiceAction | null>(null);
  const pendingAction = localAction ?? status.serviceAction ?? null;
  const activeAction = useRef<ServiceAction | null>(null);
  const revision = useRef(0);
  const statusRefreshInFlightRef = useRef(false);

  const applyStatus = (nextStatus: TStatus) => {
    setStatus(nextStatus);
  };

  const refreshStatus = useCallback(
    async (silent = false) => {
      if (statusRefreshInFlightRef.current || activeAction.current) return;

      statusRefreshInFlightRef.current = true;

      try {
        const requestedAt = revision.current;
        const nextStatus = await service.status();
        if (requestedAt === revision.current) applyStatus(nextStatus);
      } catch (error) {
        if (!silent) {
          toast.error("状态刷新失败", {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        statusRefreshInFlightRef.current = false;
        setInitialLoading(false);
      }
    },
    [service],
  );

  const toggleService = useCallback(async () => {
    if (activeAction.current && !(pendingAction === "stop" && activeAction.current === "stop")) return;
    const action = pendingAction === "stop" ? "restart" : status.running ? "stop" : "start";
    const request = ++revision.current;
    activeAction.current = action;
    setPendingAction(action);

    try {
      const nextStatus = await (action === "stop" ? service.stop() : service.start());
      if (request !== revision.current) return;
      applyStatus(nextStatus);
      const errors = (nextStatus as TStatus & { accountErrors?: Record<string, string> })
        .accountErrors;
      if (errors && Object.keys(errors).length)
        toast.warning("部分账号启动失败，其他账号继续运行", {
          description: Object.values(errors).join("；"),
        });
      toast.success(successMessage(nextStatus));
    } catch (error) {
      if (request !== revision.current) return;
      const directoryWarning = action !== "stop" ? globalDirectoriesWarning(error) : null;
      if (directoryWarning !== null) {
        toast.warning("文件与目录未配置", {
          description: directoryWarning,
        });
      } else {
        toast.error("操作失败", {
          description: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (request === revision.current) {
        activeAction.current = null;
        setPendingAction(null);
        window.dispatchEvent(new Event("app:service-changed"));
      }
    }
  }, [pendingAction, service, status.running, successMessage]);

  useEffect(() => {
    if (!window.ipcRenderer) return;
    void refreshStatus();

    const statusRefreshInterval = window.setInterval(() => {
      void refreshStatus(true);
    }, 3000);
    const refresh = () => void refreshStatus(true);
    window.addEventListener("app:service-changed", refresh);

    return () => {
      window.clearInterval(statusRefreshInterval);
      window.removeEventListener("app:service-changed", refresh);
    };
  }, [refreshStatus]);

  return {
    initialLoading,
    loading: pendingAction !== null,
    pendingAction,
    refreshStatus,
    status,
    toggleService,
  };
}

export function ServiceControlButtonPage({
  loading,
  pendingAction,
  running,
  startLabel = "启动服务",
  stopLabel = "停止服务",
  toolbarAction,
  additionalAction,
  startDisabled = false,
  beforeBrowserInstances,
  children,
  onToggle,
}: {
  loading: boolean;
  pendingAction: ServiceAction | null;
  running: boolean;
  startLabel?: string;
  stopLabel?: string;
  toolbarAction?: ReactNode;
  additionalAction?: ReactNode;
  startDisabled?: boolean;
  beforeBrowserInstances?: ReactNode;
  children?: ReactNode;
  onToggle: () => void;
}) {
  const connected = Boolean(window.ipcRenderer);
  const label =
    pendingAction === "restart" ? "正在重启…" : pendingAction === "start"
      ? "正在启动…"
      : pendingAction === "stop"
        ? "正在停止…"
        : running
          ? stopLabel
          : startLabel;
  return (
    <main className="service-workspace flex min-h-full min-w-0 flex-col">
      <WorkspaceActions label="服务操作">
        {toolbarAction}
        <Button
          aria-busy={loading}
          aria-pressed={running}
          aria-label={label}
          title={label}
          className="h-7 min-w-20 px-3 text-xs"
          size="sm"
          disabled={loading || !connected || (!running && startDisabled)}
          variant={running ? "secondary" : "default"}
          onClick={onToggle}
        >
          <span>{label}</span>
        </Button>
        {pendingAction === "stop" && (
          <Button size="sm" variant="outline" disabled={!connected || startDisabled} onClick={onToggle}>
            停止后重新启动
          </Button>
        )}
      </WorkspaceActions>
      <div className={`${managementTableClass} flex-1`}>
        {additionalAction}
        {!connected && (
          <p
            role="status"
            className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
          >
            请在桌面应用中管理浏览器实例
          </p>
        )}
        {beforeBrowserInstances}
        {children}
      </div>
    </main>
  );
}
