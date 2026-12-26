import type { RegisterTools } from "@dramabridge/mcp-server";
import { z } from "zod";
import { collectionSchedules } from "../../../src/platforms/shared/collection-schedules";
import type { PlatformId } from "../registry";
import type { collectionAccountServices } from "./collection-accounts";

function output(data: Record<string, unknown>) {
  return {
    structuredContent: data,
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

const accountId = z.string().trim().min(1).describe("采集账号 ID，保留前导零，创建后不可修改");
const accountName = z.string().trim().min(1);
const schedule = z.enum(collectionSchedules.map(item => item.label)).optional()
  .describe("预设频率，定时计划为本机时间 09:00。和 cron 二选一");
const cron = z.string().trim().min(1).max(128).nullable().optional()
  .describe("自定义五段数字 Cron（分 时 日 月 星期），例如 0 0 * * * 每天零点。按运行 DramaBridge 的电脑时间执行，null 关闭定时。不能同时传 schedule");
const playbackDays = z.union([z.literal(1), z.literal(7)]).optional()
  .describe("播放量统计天数，仅快手、淘宝、QQ、抖音支持");

function frequency(label?: string, expression?: string | null) {
  if (expression !== undefined) {
    if (label !== undefined) throw Error("schedule 和 cron 只能设置一项");
    return expression === null ? { cron: null } : { cron: expression, customCron: true as const };
  }
  if (!label) return { cron: null };
  const option = collectionSchedules.find(item => item.label === label);
  if (!option) throw Error("无效的采集频率");
  return { cron: option.cron, intervalDays: option.intervalDays };
}

export function createCollectionAccountTools(services: typeof collectionAccountServices): RegisterTools {
  const platform = z.enum([...services.keys()]).describe("list_platforms 返回的平台 ID");
  function service(id: PlatformId) {
    const accountService = services.get(id);
    if (!accountService) throw Error("平台未注册采集账号管理");
    return accountService;
  }

  return (server) => {
    server.registerTool("collection_account_list", {
      description: "列出指定平台的采集账号及采集设置。省略平台时列出全部平台。",
      annotations: { readOnlyHint: true },
      inputSchema: z.strictObject({ platform: platform.optional() }),
    }, ({ platform }) => {
      const ids = platform ? [platform] : [...services.keys()];
      return output({ accounts: ids.flatMap(id => service(id).list().map(item => ({ platform: id, ...item }))) });
    });

    server.registerTool("collection_account_add", {
      description: "添加一个采集账号，默认仅手动采集。登录需另行打开登录窗口。",
      annotations: { destructiveHint: false },
      inputSchema: z.strictObject({ platform, accountId, accountName, schedule, cron, playbackDays }),
    }, ({ platform, accountId, accountName, schedule, cron, playbackDays }) => {
      const accounts = service(platform).add({ accountId, accountName, ...frequency(schedule, cron), playbackDays });
      return output({ platform, account: accounts.find(item => item.accountId === accountId) });
    });

    server.registerTool("collection_account_update", {
      description: "编辑采集账号名称、采集频率或统计周期。省略的字段保持原值。",
      annotations: { destructiveHint: true, idempotentHint: true },
      inputSchema: z.strictObject({ platform, accountId, accountName: accountName.optional(), schedule, cron, playbackDays }),
    }, ({ platform, accountId, accountName, schedule, cron, playbackDays }) => {
      if (accountName === undefined && schedule === undefined && cron === undefined && playbackDays === undefined) {
        throw Error("请至少提供一项要修改的设置");
      }
      const target = service(platform);
      const current = target.list().find(item => item.accountId === accountId);
      if (!current) throw Error("当前平台没有这个采集账号");
      const accounts = target.update(accountId, {
        accountName: accountName ?? current.accountName,
        playbackDays: playbackDays ?? current.playbackDays,
        ...(schedule !== undefined || cron !== undefined ? frequency(schedule, cron) : { cron: current.cron, intervalDays: current.intervalDays }),
      });
      return output({ platform, account: accounts.find(item => item.accountId === accountId) });
    });

    server.registerTool("collection_account_delete", {
      description: "从指定平台采集列表移除一个账号，保留实例和登录数据。仅在用户明确要求删除时调用。",
      annotations: { destructiveHint: true },
      inputSchema: z.strictObject({ platform, accountId }),
    }, ({ platform, accountId }) => {
      service(platform).remove(accountId);
      return output({ platform, accountId, deleted: true });
    });

    server.registerTool("collection_account_login", {
      description: "打开或聚焦采集账号登录窗口，由用户完成登录或验证。打开后请用 collection_account_status 检查登录结果。",
      annotations: { destructiveHint: false },
      inputSchema: z.strictObject({ platform, accountId }),
    }, async ({ platform, accountId }) => {
      await service(platform).login(accountId);
      return output({ platform, accountId, opened: true });
    });

    server.registerTool("collection_account_status", {
      description: "检查一个或该平台全部采集账号，不启动浏览器。active 表示浏览器正在运行，progress 仅在排队或执行期间显示当前步骤。lastCollection 提供最近结果和上次成功时间 lastSuccessAt（毫秒时间戳）。logged-in 为当前已登录，last-logged-in 仅代表上次已登录，not-logged-in 未登录，login-required 需要登录，verification-required 需要验证，rate-limited 表示验证过于频繁，请暂停操作，unknown 无法判断。",
      annotations: { readOnlyHint: true },
      inputSchema: z.strictObject({ platform, accountId: accountId.optional() }),
    }, async ({ platform, accountId }) => {
      const accounts = service(platform);
      const statuses = await accounts.status(accountId);
      const results = new Map(accounts.results().map(result => [result.accountId, result]));
      return output({ platform, statuses: statuses.map(status => {
        const result = results.get(status.accountId);
        if (!result) return status;
        const { outcome, runId, finishedAt, lastSuccessAt } = result;
        return { ...status, lastCollection: { outcome, runId, finishedAt, lastSuccessAt } };
      }) });
    });
  };
}
