import { createHash } from "node:crypto";
import type { RegisterTools } from "@dramabridge/mcp-server";
import { z } from "zod";
import type { createBaiduNetdiskHttpApi } from "./http-api";
import { externalDownloadSchema, type ExternalDownloadTask } from "./external-downloads";
import { publicExternalDownloadTask } from "./external-download-routes";

type Operations = Pick<ReturnType<typeof createBaiduNetdiskHttpApi>["operations"], "manager" | "progress" | "control" | "status">;
const taskId = z.uuid().describe("由 baidu_download 或 baidu_download_list 返回的任务 ID");
const prefix = "mcp:baidu:";

function owned(task: ExternalDownloadTask) {
  return task.submittedViaMcp === true;
}

function output(data: Record<string, unknown>) {
  return {
    structuredContent: data,
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

export function createBaiduTools(ops: Operations): RegisterTools {
  return (server) => {
    function lookup(id: string) {
      const task = ops.manager().get(id);
      if (!owned(task)) throw Error("只能操作通过此 DramaBridge MCP 服务提交的百度网盘任务");
      return task;
    }

    server.registerTool("baidu_netdisk_status", {
      description: "检查运行 DramaBridge 的电脑上百度网盘客户端是否可用。ready 表示连接就绪，不代表已登录。",
      annotations: { readOnlyHint: true },
      inputSchema: z.strictObject({}),
    }, async () => {
      const { supported, appRunning, ready, message } = await ops.status();
      return output({ supported, appRunning, ready, message });
    });

    server.registerTool("baidu_download", {
      description: "从一个百度网盘分享下载短剧视频和可选配套素材，保存到运行 DramaBridge 的电脑的素材目录。仅在用户要求下载时调用。立即返回任务，queued/running 表示尚未完成，每隔 10 秒用 baidu_download_status 查询。相同请求复用任务，失败后用 retry。",
      annotations: { destructiveHint: false, idempotentHint: true },
      inputSchema: z.strictObject({
        shareText: z.string().trim().min(1).max(4096).describe("单条百度分享文本，含 pan.baidu.com/s/ 链接和 pwd 参数或提取码"),
        resourceName: z.string().trim().min(1).max(100).describe("剧名或资源名称，不含路径"),
        episodeCount: z.number().int().positive().max(10000).optional().describe("全剧总集数，未知时省略以自动识别"),
        includeAssets: z.boolean().optional().describe("同时下载配套素材，默认开启。只下载视频时传 false"),
      }),
    }, ({ shareText, resourceName, episodeCount, includeAssets }) => {
      const links = shareText.match(/https?:\/\/pan\.baidu\.com\/s\//gi);
      if (links?.length !== 1) throw Error("每次请提供一个百度网盘分享链接");
      const link = shareText.match(/https?:\/\/pan\.baidu\.com\/s\/([\w-]+)(?=[?\s#，。；,;]|$)/i);
      const code = shareText.match(/[?&]pwd=([a-zA-Z0-9]{4})(?![a-zA-Z0-9])/)?.[1]
        ?? shareText.match(/(?:提取码|密码|pwd)[:：\s]*([a-zA-Z0-9]{4})(?![a-zA-Z0-9])/i)?.[1];
      if (!link || !code) throw Error("请提供有效的百度网盘分享链接及四位提取码");
      const input = {
        shareText: `https://pan.baidu.com/s/${link[1]}?pwd=${code}`,
        resourceName, episodeCount, inferEpisodeCount: episodeCount === undefined,
        downloadAssetMaterials: includeAssets ?? true,
      };
      const requestId = prefix + createHash("sha256").update(JSON.stringify(input)).digest("hex");
      const parsed = externalDownloadSchema.safeParse({ ...input, requestId });
      if (!parsed.success) throw Error(parsed.error.issues.map(issue => issue.message).join("，"));
      const { task, created } = ops.manager().submit(parsed.data, "mcp");
      return output({ ...publicExternalDownloadTask(task), created });
    });

    server.registerTool("baidu_download_list", {
      description: "列出此服务最近收到的百度网盘 MCP 下载任务，按更新时间倒序。可用剧名查找任务 ID。",
      annotations: { readOnlyHint: true },
      inputSchema: z.strictObject({
        name: z.string().trim().min(1).max(100).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
    }, ({ name, limit }) => {
      const tasks = ops.manager().store.list()
        .filter(task => owned(task) && (!name || task.request.resourceName.includes(name)))
        .slice(0, limit ?? 10).map(publicExternalDownloadTask);
      return output({ tasks });
    });

    server.registerTool("baidu_download_status", {
      description: "查询 MCP 下载进度、速度及错误。仅 completed 表示已完成，运行 DramaBridge 的电脑上的保存目录见 result.localPath。",
      annotations: { readOnlyHint: true },
      inputSchema: z.strictObject({ taskId }),
    }, ({ taskId }) => {
      const task = lookup(taskId);
      return output({ ...publicExternalDownloadTask(task), progress: task.status === "running" ? ops.progress(task) : undefined });
    });

    server.registerTool("baidu_download_control", {
      description: "按用户要求暂停或继续正在下载的 MCP 任务，或重试失败、超时、中断的任务。暂停不会延长超时时间。",
      inputSchema: z.strictObject({ taskId, action: z.enum(["pause", "resume", "retry"]) }),
    }, async ({ taskId, action }) => {
      const task = lookup(taskId);
      if (action === "retry") {
        if (!["failed", "timed_out", "interrupted"].includes(task.status)) throw Error("只能重试失败、超时或中断的任务");
        return output(publicExternalDownloadTask(ops.manager().retry(taskId)));
      }
      const assertCurrent = () => {
        const current = lookup(taskId);
        if (current.status !== "running" || current.attempt !== task.attempt) throw Error("任务未在下载或已切换到另一次尝试");
      };
      assertCurrent();
      await ops.control(task, action, assertCurrent);
      return output({ taskId, action, submitted: true });
    });
  };
}
