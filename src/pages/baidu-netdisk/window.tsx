import { useEffect, useState } from "react";
import { FolderIcon as Folder } from "@/components/ui/solar-icons";

import { DriveStep } from "@/components/drive-focus";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/notifications";
import { baiduNetdiskErrorMessage } from "@/platforms/baidu-netdisk/errors";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import {
  controlBaiduNetdiskCdp,
  getBaiduNetdiskConfig,
  getBaiduNetdiskStatus,
  saveBaiduNetdiskConfig,
  selectBaiduNetdiskExecutable,
  type BaiduNetdiskCdpStatus,
} from "@/platforms/baidu-netdisk/service";

type BaiduAction = "start" | "restart";

export function BaiduNetdiskPanel() {
  const [status, setStatus] = useState<BaiduNetdiskCdpStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusRefreshing, setStatusRefreshing] = useState(false);
  const [actionPending, setActionPending] = useState<BaiduAction | null>(null);
  const [installPath, setInstallPath] = useState("");
  const [installPathPending, setInstallPathPending] = useState<"select" | "reset" | "save" | null>(
    null,
  );
  const [savedInstallPath, setSavedInstallPath] = useState("");
  const [installPathMessage, setInstallPathMessage] = useState<string | null>(null);
  const [installPathError, setInstallPathError] = useState<string | null>(null);

  const shouldRestart = Boolean(status?.appRunning);
  const showClientSetup = Boolean(statusError || (status && !status.ready && !status.rechecking));
  const automatic = !installPath && !savedInstallPath;
  const detectedDirectory =
    automatic && !statusRefreshing && status?.executablePath
      ? status.executablePath.replace(
          /(?:[\\/]module[\\/]BrowserEngine)?[\\/]BaiduNetdisk(?:Unite)?\.exe$|\/Contents\/MacOS\/BaiduNetdisk$/i,
          "",
        )
      : "";

  function installationHint() {
    if (!status?.supported || installPath !== savedInstallPath) return installPathMessage;
    if (automatic) {
      if (detectedDirectory) return "已自动找到百度网盘，可直接连接";
      if (actionPending) return "正在查找并连接百度网盘…";
      if (statusRefreshing) return "正在检查安装位置…";
      return "连接时会自动搜索本机目录，无需填写";
    }
    if (!statusRefreshing && !status.executablePath) return "已保存的目录不可用，请点击“自动查找”";
    return installPathMessage;
  }
  const hint = installationHint();

  const refreshStatus = async () => {
    setStatusRefreshing(true);

    try {
      const nextStatus = await getBaiduNetdiskStatus();
      setStatus(nextStatus);
      setStatusError(null);
    } catch (error) {
      setStatusError(baiduNetdiskErrorMessage(error));
      toast.error("读取百度网盘状态失败", { description: baiduNetdiskErrorMessage(error) });
    } finally {
      setStatusRefreshing(false);
    }
  };

  useEffect(() => {
    void refreshStatus();
  }, []);

  useEffect(() => {
    if (statusRefreshing || actionPending || !status || status.ready || !status.supported) return;
    const timer = window.setTimeout(() => void refreshStatus(), 3000);
    return () => window.clearTimeout(timer);
  }, [status, statusRefreshing, actionPending]);

  useEffect(() => {
    let disposed = false;

    void (async () => {
      try {
        const result = await getBaiduNetdiskConfig();
        const nextInstallPath = result.config.executablePath.trim();

        if (!disposed) {
          setInstallPath(nextInstallPath);
          setSavedInstallPath(nextInstallPath);
          setInstallPathError(null);
        }
      } catch (error) {
        if (!disposed) {
          setInstallPathError(baiduNetdiskErrorMessage(error));
          toast.error("读取网盘配置失败", { description: baiduNetdiskErrorMessage(error) });
        }
      }
    })();

    return () => {
      disposed = true;
    };
  }, []);

  const handleSelectInstallPath = () => {
    void (async () => {
      setInstallPathPending("select");
      setInstallPathMessage(null);
      setInstallPathError(null);

      try {
        const result = await selectBaiduNetdiskExecutable();
        if (!result) return;
        const nextInstallPath = result.config.executablePath.trim();

        setInstallPath(nextInstallPath);
        setSavedInstallPath(nextInstallPath);
        setInstallPathMessage("安装目录已保存，启动文件将自动识别");
        void refreshStatus();
      } catch (error) {
        setInstallPathError(baiduNetdiskErrorMessage(error));
        toast.error("选择安装目录失败", { description: baiduNetdiskErrorMessage(error) });
      } finally {
        setInstallPathPending(null);
      }
    })();
  };

  const handleResetInstallPath = () => {
    void (async () => {
      setInstallPathPending("reset");
      setInstallPathMessage(null);
      setInstallPathError(null);

      try {
        const result = await saveBaiduNetdiskConfig({ executablePath: "" });
        setInstallPath(result.config.executablePath.trim());
        setSavedInstallPath(result.config.executablePath.trim());
        setInstallPathMessage("已恢复默认自动查找");
        void refreshStatus();
      } catch (error) {
        setInstallPathError(baiduNetdiskErrorMessage(error));
        toast.error("恢复自动查找失败", { description: baiduNetdiskErrorMessage(error) });
      } finally {
        setInstallPathPending(null);
      }
    })();
  };

  const handleStart = (restart: boolean) => {
    void (async () => {
      setActionPending(restart ? "restart" : "start");
      setStatusError(null);

      try {
        const result = await controlBaiduNetdiskCdp(restart);
        setStatus(result.status);
      } catch (error) {
        toast.error(restart ? "百度网盘重启失败" : "百度网盘启动失败", {
          description: baiduNetdiskErrorMessage(error),
        });
      } finally {
        setActionPending(null);
      }
    })();
  };

  const handleSaveInstallPath = () => {
    void (async () => {
      setInstallPathPending("save");
      setInstallPathMessage(null);
      setInstallPathError(null);
      try {
        const result = await saveBaiduNetdiskConfig({ executablePath: installPath });
        setInstallPath(result.config.executablePath);
        setSavedInstallPath(result.config.executablePath);
        setInstallPathMessage(
          result.config.executablePath
            ? "安装目录已保存，启动文件将自动识别"
            : "已恢复默认自动查找",
        );
        void refreshStatus();
      } catch (error) {
        setInstallPathError(baiduNetdiskErrorMessage(error));
        toast.error("保存安装目录失败", { description: baiduNetdiskErrorMessage(error) });
      } finally {
        setInstallPathPending(null);
      }
    })();
  };

  return (
    <DriveStep delay={0.25} className="border-t border-border/60 pt-3">
      <div className="grid gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {status && !status.rechecking ? (
            <Button
              type="button"
              size="xs"
              disabled={
                actionPending !== null ||
                installPathPending !== null ||
                installPath !== savedInstallPath ||
                status.supported === false
              }
              onClick={() => handleStart(shouldRestart)}
            >
              {actionPending ? "连接中…" : shouldRestart ? "重启连接" : "启动并连接"}
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={statusRefreshing || actionPending !== null}
            onClick={() => void refreshStatus()}
          >
            {statusRefreshing ? "检查中…" : "检查连接"}
          </Button>
        </div>

        {status && !status.ready && <p className="text-xs text-muted-foreground">{status.message}</p>}
        {status?.os === "darwin" ? (
          <p className="text-xs text-muted-foreground">
            首次连接需联网准备组件；客户端打开后，如提示登录，请先完成登录
          </p>
        ) : null}
        {showClientSetup ? (
          <DriveStep delay={0.32} className="grid gap-1.5 border-t border-border/60 pt-2.5">
            <label htmlFor="baidu-netdisk-install-path" className="text-xs font-medium">
              百度网盘安装目录
            </label>
            <InputGroup className="h-8">
              <InputGroupInput
                id="baidu-netdisk-install-path"
                value={installPath}
                onChange={(event) => {
                  setInstallPath(event.target.value);
                  setInstallPathMessage(null);
                  setInstallPathError(null);
                }}
                disabled={installPathPending !== null || actionPending !== null}
                title={installPath || detectedDirectory || undefined}
                placeholder={
                  detectedDirectory ||
                  (status?.os === "darwin" ? "自动查找 BaiduNetdisk.app" : "留空自动查找")
                }
                className="text-ellipsis text-xs md:text-xs"
                aria-invalid={Boolean(installPathError)}
              />
              <InputGroupAddon align="inline-end">
                {installPath !== savedInstallPath ? (
                  <InputGroupButton
                    className="text-xs"
                    disabled={installPathPending !== null || actionPending !== null}
                    onClick={handleSaveInstallPath}
                  >
                    {installPathPending === "save" ? "保存中" : "保存"}
                  </InputGroupButton>
                ) : null}
                {savedInstallPath ? (
                  <InputGroupButton
                    className="text-xs"
                    disabled={installPathPending !== null || actionPending !== null}
                    onClick={handleResetInstallPath}
                  >
                    {installPathPending === "reset" ? "恢复中" : "自动查找"}
                  </InputGroupButton>
                ) : null}
                <InputGroupButton
                  className="text-xs"
                  aria-label="选择百度网盘安装目录"
                  disabled={installPathPending !== null || actionPending !== null}
                  onClick={handleSelectInstallPath}
                >
                  <Folder aria-hidden="true" />
                  {installPathPending === "select" ? "选择中" : "选择目录"}
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
            {hint ? (
              <p className="px-1 text-xs text-muted-foreground" role="status">
                {hint}
              </p>
            ) : null}
          </DriveStep>
        ) : null}
      </div>
    </DriveStep>
  );
}
