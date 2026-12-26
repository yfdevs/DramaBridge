import { collectionAccountServices } from "./platforms/shared/collection-accounts";
import { createCollectionAccountTools } from "./platforms/shared/collection-account-mcp";
import { platformTools, startMcpServer } from "@dramabridge/mcp-server";
import { baiduDownloadOperations } from "./local-api";
import { createBaiduTools } from "./platforms/baidu-netdisk/mcp";
import { createYoutubeTools } from "./platforms/youtube-drama/mcp";
import { requestYoutubeData, youtubeRuntimeSummary } from "./platforms/youtube-drama";
import { trpcIpc } from "./ipc";
import { getMainLogDir, logMain } from "./main-logger";
import { getPlatformLogDir, listPlatformStates } from "./platforms/registry";
import { baiduNetdiskLogDir } from "./platforms/baidu-netdisk";
import { createDiagnosticTools } from "./mcp-diagnostics";
import { app, dialog, shell } from "electron";
import { createPddTools } from "./platforms/pinduoduo-drama/mcp";
import { runPddEpisodeCommand } from "./platforms/pinduoduo-drama";

let startup: ReturnType<typeof startMcpServer> | undefined;

export function initializeMcp() {
  const service = startMcpServer([
    platformTools(listPlatformStates),
    createDiagnosticTools({
      sources: [
        { id: "app", label: "软件及界面", directory: getMainLogDir },
        { id: "baidu-netdisk", label: "百度网盘", directory: baiduNetdiskLogDir },
        ...listPlatformStates().map(({ id, label }) => ({
          id, label, directory: () => getPlatformLogDir(id),
        })),
      ],
      version: app.getVersion(),
      trash: file => shell.trashItem(file),
      async approve(address, action, destructive) {
        const { response } = await dialog.showMessageBox({
          type: "warning", title: "DramaBridge · MCP 诊断请求",
          message: `来自 ${address} 的请求：${action}`,
          detail: "仅在你认识请求方并正在协助排查时允许。日志即使经过脱敏，仍可能包含业务信息。",
          buttons: ["拒绝", destructive ? "移到回收站" : "允许本次请求"],
          defaultId: 0, cancelId: 0, noLink: true,
        });
        logMain("info", "MCP 诊断授权", { address, action, allowed: response === 1 });
        return response === 1;
      },
    }),
    createCollectionAccountTools(collectionAccountServices),
    createBaiduTools(baiduDownloadOperations),
    createYoutubeTools(requestYoutubeData, youtubeRuntimeSummary),
    createPddTools(request => runPddEpisodeCommand(request, undefined, "MCP")),
  ]);
  startup = service;
  void service.catch((error) => logMain("error", "MCP 启动失败", error));
  trpcIpc.handle("app:mcp:status", async () => {
    try {
      return { urls: (await service).urls() };
    } catch (error) {
      return { urls: [], error: error instanceof Error ? error.message : String(error) };
    }
  });
}

export async function stopMcp() {
  const service = await startup?.catch(() => undefined);
  await service?.close();
}
