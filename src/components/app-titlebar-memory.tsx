import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import appLogo from "@/assets/dramabridge-logo.png";
import { ActivityIcon as Activity, CloudDownloadIcon as CloudDownload, HardDriveIcon as HardDrive } from "@/components/ui/solar-icons";

import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { BaiduNetdiskPanel } from "@/pages/baidu-netdisk/window";
import {
  getBaiduNetdiskStatus,
  getBaiduNetdiskQuota,
  type BaiduNetdiskCdpStatus,
  type BaiduNetdiskQuota,
} from "@/platforms/baidu-netdisk/service";

type AppRuntimeStatus = {
  browserInstanceCount: number;
  runningPlatformCount: number;
  totalPlatformCount: number;
  disk?: {
    storageDrive: {
      directory: string;
      usedBytes: number;
      totalBytes: number;
      availableBytes: number;
      usedPercent: number;
    } | null;
  };
  memory: {
    systemUsedBytes: number;
    systemTotalBytes: number;
    systemUsedPercent: number;
  };
};

const titlebarMetricClass =
  "app-chrome-control inline-flex h-6 select-none items-center gap-1.5 rounded-md px-1.5 text-[11px] leading-none [-webkit-app-region:no-drag]";

const titlebarIconButtonClass =
  "app-chrome-control inline-flex size-6 cursor-pointer select-none items-center justify-center rounded-md [-webkit-app-region:no-drag]";

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "-";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value.toFixed(value >= 10 || unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function formatPercent(percent: number | null) {
  if (percent === null || !Number.isFinite(percent)) {
    return "--";
  }

  return `${Math.round(Math.min(Math.max(percent, 0), 100))}%`;
}

function formatCheckedAt(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function CapacityDetails({ label, used, total, available, percent }: {
  label: string;
  used: number;
  total: number;
  available: number;
  percent: number;
}) {
  const value = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0));
  const tone = value >= 90
    ? "from-orange-400 to-rose-500 text-rose-700 dark:text-rose-400"
    : value >= 80
      ? "from-yellow-400 to-orange-500 text-amber-700 dark:text-amber-400"
      : "from-cyan-400 to-blue-500 text-blue-700 dark:text-sky-400";
  const percentage = `${Number(value.toFixed(1))}%`;

  return (
    <div className="space-y-2 tabular-nums">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-muted-foreground">
          可用 <strong className="ml-0.5 text-base font-semibold tracking-tight text-popover-foreground">{formatBytes(available)}</strong>
        </span>
        <span className={`font-medium ${tone}`}>已用 {percentage}</span>
      </div>
      <div
        role="meter"
        aria-label={`${label}已使用`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        aria-valuetext={`${formatBytes(used)}，占 ${percentage}`}
        className="progress-ticks [--tick-width:2.5%] h-4 bg-foreground/10 dark:bg-foreground/15"
      >
        <div
          className={`h-full bg-linear-to-r motion-safe:transition-[width] motion-safe:duration-300 ${tone}`}
          style={{ width: `${value}%` }}
        />
      </div>
      <div className="flex justify-between gap-2 text-muted-foreground">
        <span>已用 {formatBytes(used)}</span>
        <span>总量 {formatBytes(total)}</span>
      </div>
    </div>
  );
}

function memoryIconClass(percent: number | null) {
  if (percent === null) {
    return "text-muted-foreground/70";
  }

  if (percent >= 90) {
    return "text-rose-500";
  }

  if (percent >= 75) {
    return "text-amber-500";
  }

  return "text-emerald-500";
}

function diskIconClass(percent: number | null) {
  if (percent === null) {
    return "text-muted-foreground/70";
  }

  if (percent >= 90) {
    return "text-rose-500";
  }

  if (percent >= 80) {
    return "text-amber-500";
  }

  return "text-cyan-500";
}

function baiduNetdiskIconClass(status: BaiduNetdiskCdpStatus | null, error: string | null, rechecking: boolean) {
  if (rechecking) return "text-amber-500";
  if (error || (status && !status.ready)) {
    return "text-rose-500";
  }

  if (status?.ready) {
    return "text-emerald-500";
  }

  return "text-muted-foreground/70";
}

function baiduNetdiskSummary(status: BaiduNetdiskCdpStatus | null, error: string | null) {
  if (error) {
    return "状态读取失败";
  }

  if (!status) {
    return "读取中";
  }

  if (status.ready) {
    return "已连接";
  }

  if (!status.appRunning) {
    return "百度网盘未启动";
  }

  if (!status.cdpRunning) {
    return "未以 CDP 模式启动";
  }

  return status.message;
}

async function getAppRuntimeStatus() {
  if (!window.ipcRenderer) {
    throw new Error("应用运行状态仅在 Electron 应用内可用");
  }

  return window.ipcRenderer.invoke("app:runtime:status") as Promise<AppRuntimeStatus>;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function ensureTitlebarMemoryHost() {
  const titlebar = document.querySelector<HTMLElement>(".cet-titlebar");

  if (!titlebar) {
    return null;
  }

  const existingHost = titlebar.querySelector<HTMLElement>("[data-app-titlebar-memory-host]");

  if (existingHost) {
    return existingHost;
  }

  const host = document.createElement("div");
  host.dataset.appTitlebarMemoryHost = "true";
  host.className = [
    "app-titlebar-memory-host absolute top-0 z-[100] flex h-(--app-titlebar-height) items-center [-webkit-app-region:no-drag]",
    "mac:right-[max(12px,var(--app-titlebar-right-reserve))] mac:left-auto mac:pr-0 mac:pl-1",
    "win:right-auto win:left-[max(12px,var(--app-titlebar-left-reserve))] win:pr-1",
    "linux:right-auto linux:left-[max(12px,var(--app-titlebar-left-reserve))] linux:pr-1",
  ].join(" ");
  titlebar.append(host);

  return host;
}

// The Electron titlebar has z-index 99999. Both portals must clear its drag region.
const titlebarPopupProps = {
  side: "bottom",
  align: "start",
  alignOffset: 0,
  sideOffset: 10,
  collisionAvoidance: { side: "none", align: "shift", fallbackAxisSide: "none" },
  positionerClassName: "z-[100000] [-webkit-app-region:no-drag]",
} as const;
const titlebarPopupClass =
  "max-h-[calc(100dvh-var(--app-titlebar-height)-16px)] max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain p-2.5 text-xs data-[side=bottom]:slide-in-from-top-0 data-closed:pointer-events-none";

type TitlebarMetricProps = {
  ariaLabel: string;
  icon?: ReactNode;
  label: string;
  value: ReactNode;
};

function TitlebarMetric({ ariaLabel, icon, label, value }: TitlebarMetricProps) {
  return (
    <span aria-label={ariaLabel} className={titlebarMetricClass}>
      {icon}
      <span className="font-medium text-muted-foreground max-[840px]:hidden">{label}</span>
      <span className="font-medium tabular-nums text-foreground">{value}</span>
    </span>
  );
}

export function AppTitlebarMemory() {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<AppRuntimeStatus | null>(null);
  const [baiduStatus, setBaiduStatus] = useState<BaiduNetdiskCdpStatus | null>(null);
  const [baiduError, setBaiduError] = useState<string | null>(null);
  const [baiduRechecking, setBaiduRechecking] = useState(false);
  const [baiduQuota, setBaiduQuota] = useState<BaiduNetdiskQuota | null>(null);
  const [activePopup, setActivePopup] = useState<"storage" | "netdisk" | null>(null);
  const baiduReady = baiduStatus?.ready === true && !baiduError;

  const updatePopup = (popup: "storage" | "netdisk", open: boolean) => {
    // A delayed close from the previous popup must not close the next one.
    setActivePopup((current) => open ? popup : current === popup ? null : current);
  };

  const dismissOtherPopup = (popup: "storage" | "netdisk") => {
    setActivePopup((current) => current === popup ? current : null);
  };

  useEffect(() => {
    const dismiss = () => setActivePopup(null);
    const dismissWhenHidden = () => {
      if (document.hidden) dismiss();
    };
    window.addEventListener("blur", dismiss);
    document.addEventListener("visibilitychange", dismissWhenHidden);
    return () => {
      window.removeEventListener("blur", dismiss);
      document.removeEventListener("visibilitychange", dismissWhenHidden);
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let observer: MutationObserver | null = null;

    const mountHost = () => {
      const nextHost = ensureTitlebarMemoryHost();

      if (!nextHost) {
        return false;
      }

      if (!disposed) {
        setHost(nextHost);
      }

      return true;
    };

    if (!mountHost()) {
      observer = new MutationObserver(() => {
        if (mountHost()) {
          observer?.disconnect();
          observer = null;
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }

    return () => {
      disposed = true;
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    let disposed = false;

    const refreshRuntimeStatus = async () => {
      try {
        const nextStatus = await getAppRuntimeStatus();

        if (!disposed) {
          setRuntimeStatus(nextStatus);
        }
      } catch {
        if (!disposed) {
          setRuntimeStatus(null);
        }
      }
    };

    void refreshRuntimeStatus();
    const interval = window.setInterval(() => {
      void refreshRuntimeStatus();
    }, 2000);

    return () => {
      disposed = true;
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    let disposed = false;

    let reading = false;
    let recentlyConnected = false;
    let misses = 0;
    const refreshBaiduStatus = async () => {
      if (reading) return;
      reading = true;
      try {
        const nextStatus = await getBaiduNetdiskStatus();

        if (!disposed) {
          if (nextStatus.ready) {
            recentlyConnected = true;
            misses = 0;
          } else {
            misses += 1;
          }
          setBaiduRechecking(!nextStatus.ready && nextStatus.supported && misses < 3 &&
            (recentlyConnected || nextStatus.cdpRunning));
          setBaiduStatus(nextStatus);
          setBaiduError(null);
        }
      } catch (error) {
        if (!disposed) {
          misses += 1;
          setBaiduRechecking(recentlyConnected && misses < 3);
          setBaiduError(errorMessage(error));
        }
      } finally {
        reading = false;
      }
    };

    void refreshBaiduStatus();
    const interval = window.setInterval(() => {
      void refreshBaiduStatus();
    }, 3000);

    return () => {
      disposed = true;
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    if (!baiduReady) {
      setBaiduQuota(null);
      return;
    }
    let disposed = false,
      reading = false;
    const refresh = async () => {
      if (reading) return;
      reading = true;
      try {
        const quota = await getBaiduNetdiskQuota();
        if (!disposed) setBaiduQuota(quota);
      } catch {
        if (!disposed) setBaiduQuota(null);
      } finally {
        reading = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [baiduReady]);

  if (!host) {
    return null;
  }

  const memory = runtimeStatus?.memory ?? null;
  const percent = memory?.systemUsedPercent ?? null;
  const percentText = formatPercent(percent);
  const storageDrive = runtimeStatus?.disk?.storageDrive ?? null;
  const storageDrivePercent = storageDrive?.usedPercent ?? null;
  const storageDrivePercentText = formatPercent(storageDrivePercent);
  const memoryText = memory
    ? `${formatBytes(memory.systemUsedBytes)} / ${formatBytes(memory.systemTotalBytes)}（${percentText}）`
    : "读取中";
  const storageDriveText = storageDrive
    ? `${storageDrive.directory}：可用 ${formatBytes(storageDrive.availableBytes)} / 总量 ${formatBytes(storageDrive.totalBytes)}（已用 ${formatPercent(storageDrivePercent)}）`
    : runtimeStatus
      ? "无法读取素材目录所在磁盘"
      : "读取中";
  const baiduSummary = baiduRechecking
    ? "暂时没有收到网盘回复，正在重新检查连接。已有下载可能仍在进行。"
    : baiduNetdiskSummary(baiduStatus, baiduError);
  const baiduLabel = baiduRechecking ? "重连中" : baiduStatus?.supported === false ? "不支持" : "未连接";
  const baiduIcon = baiduNetdiskIconClass(baiduStatus, baiduError, baiduRechecking);
  const baiduPercent =
    baiduQuota && baiduQuota.total > 0 ? (baiduQuota.used / baiduQuota.total) * 100 : null;
  const baiduCapacity = baiduQuota
    ? `已用 ${formatBytes(baiduQuota.used)} / 总量 ${formatBytes(baiduQuota.total)}`
    : "容量暂不可用";
  const baiduCheckedAt = baiduQuota ? formatCheckedAt(baiduQuota.checkedAt) : null;

  return createPortal(
    <div className="flex h-7 translate-y-0.5 items-center gap-1.5 overflow-hidden whitespace-nowrap px-1 text-[11px] leading-none text-muted-foreground">
      <div className="mac:hidden flex shrink-0 select-none items-center gap-1.5 pr-2 text-xs font-semibold text-foreground [-webkit-app-region:drag]">
        <img src={appLogo} alt="" draggable={false} className="size-5" />
        dramabridge
      </div>
      <div className="flex h-6 items-center gap-1">
        <TitlebarMetric
          ariaLabel={`系统内存：${memoryText}`}
          icon={
            <Activity
              className={`size-3.5 shrink-0 ${memoryIconClass(percent)}`}
              aria-hidden="true"
            />
          }
          label="内存"
          value={percentText}
        />
        <HoverCard open={activePopup === "storage"} onOpenChange={(open) => updatePopup("storage", open)}>
          <HoverCardTrigger
            delay={150}
            closeDelay={80}
            onPointerEnter={() => dismissOtherPopup("storage")}
            onFocus={() => dismissOtherPopup("storage")}
            aria-label={`素材盘容量：${storageDriveText}`}
            render={<button type="button" className={`${titlebarMetricClass} cursor-pointer`} />}
          >
            <HardDrive className={`size-3.5 shrink-0 ${diskIconClass(storageDrivePercent)}`} aria-hidden="true" />
            <span className="font-medium text-muted-foreground max-[840px]:hidden">素材盘</span>
            <span className="font-medium tabular-nums text-foreground">{storageDrivePercentText}</span>
          </HoverCardTrigger>
          <HoverCardContent {...titlebarPopupProps} className={`${titlebarPopupClass} w-64 space-y-2.5`}>
            <div className="flex items-center gap-1.5">
              <HardDrive className={`size-3.5 ${diskIconClass(storageDrivePercent)}`} aria-hidden="true" />
              <div className="font-medium">素材盘</div>
            </div>
            {storageDrive && storageDrivePercent !== null ? (
              <>
                <CapacityDetails label="素材盘" used={storageDrive.usedBytes} total={storageDrive.totalBytes} available={storageDrive.availableBytes} percent={storageDrivePercent} />
                <div className="flex items-start gap-2 border-t border-border/60 pt-2 text-xs">
                  <span className="shrink-0 text-muted-foreground">目录</span>
                  <span className="max-h-20 min-w-0 overflow-y-auto break-all leading-4">{storageDrive.directory}</span>
                </div>
              </>
            ) : (
              <p className="text-xs leading-relaxed text-muted-foreground">{storageDriveText}</p>
            )}
          </HoverCardContent>
        </HoverCard>
        <Popover open={activePopup === "netdisk"} onOpenChange={(open) => updatePopup("netdisk", open)}>
          <PopoverTrigger
            openOnHover
            delay={150}
            closeDelay={80}
            onPointerEnter={() => dismissOtherPopup("netdisk")}
            onFocus={() => dismissOtherPopup("netdisk")}
            aria-label={`百度网盘：${baiduSummary}；${baiduCapacity}`}
            render={
              <button
                type="button"
                className={`${titlebarIconButtonClass} w-auto gap-1.5 px-2`}
              />
            }
          >
            <CloudDownload
              className={`size-3.5 shrink-0 ${baiduIcon}`}
              aria-hidden="true"
            />
            <span>网盘</span>
            {!baiduReady && (baiduError || baiduStatus) ? (
              <span className="text-[11px] font-normal text-amber-700 dark:text-amber-400">
                {baiduLabel}
              </span>
            ) : (
              <span className="font-medium tabular-nums text-foreground">
                {baiduPercent === null ? "--" : `${baiduPercent.toFixed(1)}%`}
              </span>
            )}
          </PopoverTrigger>
          <PopoverContent {...titlebarPopupProps} className={`${titlebarPopupClass} w-72 gap-2.5`}>
            <div className="flex items-center gap-1.5">
              <CloudDownload className={`size-3.5 ${baiduIcon}`} aria-hidden="true" />
              <PopoverTitle className="min-w-0 flex-1 text-xs">百度网盘</PopoverTitle>
              <span className={`text-xs ${baiduReady ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}`}>
                {baiduReady ? "已连接" : baiduError || baiduStatus ? baiduLabel : "读取中"}
              </span>
            </div>
            {baiduReady && baiduQuota && baiduPercent !== null ? (
              <>
                <CapacityDetails label="百度网盘" used={baiduQuota.used} total={baiduQuota.total} available={Math.max(0, baiduQuota.total - baiduQuota.used)} percent={baiduPercent} />
                {baiduCheckedAt && <p className="text-xs text-muted-foreground">更新于 {baiduCheckedAt}</p>}
              </>
            ) : (
              <p className="break-words text-xs leading-relaxed text-muted-foreground">
                {baiduReady ? baiduCapacity : baiduStatus?.supported === false ? "当前系统暂不支持网盘自动下载" : baiduSummary}
              </p>
            )}
            <BaiduNetdiskPanel />
          </PopoverContent>
        </Popover>
      </div>
    </div>,
    host,
  );
}
