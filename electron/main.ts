import { initializeMcp, stopMcp } from "./mcp";
import { registerVideoSeparationHandlers } from "./tools/video-separation";
import { registerJianyingHandlers, stopJianyingProcessing } from "./tools/jianying";
import { app, BrowserWindow, Menu } from "electron";
import { registerFeishuTableHandlers } from "./integrations/feishu";
import { initializeFolio, registerFolioHandlers, stopFolio } from "./integrations/folio";

import { registerAppRuntimeHandlers } from "./app-runtime";
import { registerAppUpdaterHandlers } from "./app-updater";
import { initializeAppEnvironment } from "./core/app-environment";
import { registerGracefulShutdown } from "./core/graceful-shutdown";
import { initializeSingleInstance } from "./core/single-instance";
import { initializeSystemTray, showMainWindow } from "./core/system-tray";
import {
  appIconPath,
  createMainWindow,
  initializeMainWindowIntegration,
} from "./core/main-window";
import { isBaiduNetdiskAutoConnectOnStartupEnabled, registerGlobalAppConfigHandlers } from "./global-app-config";
import { initializeTrpcIpc } from "./ipc";
import { configureLocalApi, getLocalApiStatus, initializeLocalApi, stopLocalApi } from "./local-api";
import { getMainLogDir, logMain, registerMainProcessLogging } from "./main-logger";
import { configurePlatformLogViewer } from "./platform-logs";
import { ensureBaiduNetdiskCdpReadyOnStartup } from "./platforms/baidu-netdisk";
import {
  getGlobalRunningPlatformStatus,
  getPlatformLogDir,
  registerAllPlatformHandlers,
  stopAllPlatformServices,
} from "./platforms/registry";
import { startRuntimeAssetCleanupMonitor } from "./runtime-asset-cleanup";

// Acquire the lock before registering shutdown handlers or starting any service.
// A duplicate launch only notifies the primary process and exits.
if (initializeSingleInstance(app, showMainWindow)) startApplication();

function startApplication() {
  const environment = initializeAppEnvironment(import.meta.url);

  registerMainProcessLogging();
  logMain("info", "Application startup initiated", {
    version: app.getVersion(),
    packaged: app.isPackaged,
    appRoot: environment.appRoot,
    mainDist: environment.mainDist,
    rendererDist: environment.rendererDist,
    logDir: getMainLogDir(),
  });

  initializeMainWindowIntegration();
  registerGracefulShutdown(async () => {
    stopJianyingProcessing();
    await stopMcp();
    await stopLocalApi();
    await stopAllPlatformServices();
    await stopFolio();
  });

  app.on("window-all-closed", () => {
    logMain("info", "All windows closed");
    if (process.platform !== "darwin") app.quit();
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow(environment);
    else showMainWindow();
  });

  void app.whenReady().then(() => {
    try {
      logMain("info", "Application ready");
      Menu.setApplicationMenu(null);
      initializeSystemTray(appIconPath(environment));
      initializeTrpcIpc();
      registerFeishuTableHandlers();
      registerFolioHandlers();
      registerVideoSeparationHandlers();
      registerJianyingHandlers();
      registerAppRuntimeHandlers();
      registerGlobalAppConfigHandlers({
        getRunningPlatformCount: () => getGlobalRunningPlatformStatus().running,
        configureExternalApi: configureLocalApi,
        getExternalApiStatus: getLocalApiStatus,
      });
      registerAllPlatformHandlers();
      initializeFolio();
      void initializeLocalApi();
      initializeMcp();
      configurePlatformLogViewer(getPlatformLogDir);
      startRuntimeAssetCleanupMonitor();
      registerAppUpdaterHandlers({
        getRunningPlatformCount: () => getGlobalRunningPlatformStatus().running,
        stopAllPlatformServices,
      });
      ensureBaiduNetdiskCdpReadyInBackground();

      if (process.platform === "darwin" && environment.devServerUrl) {
        app.dock?.setIcon(appIconPath(environment));
      }
      createMainWindow(environment);
    } catch (error) {
      logMain("error", "Application startup failed", error);
      throw error;
    }
  });
}

function ensureBaiduNetdiskCdpReadyInBackground() {
  void (async () => {
    try {
      if (!isBaiduNetdiskAutoConnectOnStartupEnabled()) {
        logMain("info", "Baidu Netdisk startup connection disabled by global configuration");
        return;
      }
      logMain("info", "Checking Baidu Netdisk connection");
      const result = await ensureBaiduNetdiskCdpReadyOnStartup();
      logMain("info", "Baidu Netdisk connection check completed", {
        action: result.action,
        ready: result.status.ready,
        appRunning: result.status.appRunning,
        cdpRunning: result.status.cdpRunning,
        port: result.status.port,
        message: result.status.message,
      });
    } catch (error) {
      logMain("error", "Baidu Netdisk connection check failed", error);
    }
  })();
}
