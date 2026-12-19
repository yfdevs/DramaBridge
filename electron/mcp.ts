import { platformTools, startMcpServer } from "@dramabridge/mcp-server";
import { baiduDownloadOperations } from "./local-api";
import { createBaiduTools } from "./platforms/baidu-netdisk/mcp";
import { trpcIpc } from "./ipc";
import { logMain } from "./main-logger";
import { listPlatformStates } from "./platforms/registry";
import { createPddTools } from "./platforms/pinduoduo-drama/mcp";
import { runPddEpisodeCommand } from "./platforms/pinduoduo-drama";

let startup: ReturnType<typeof startMcpServer> | undefined;

export function initializeMcp() {
  const service = startMcpServer([
    platformTools(listPlatformStates),
    createBaiduTools(baiduDownloadOperations),
    createPddTools(runPddEpisodeCommand),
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
