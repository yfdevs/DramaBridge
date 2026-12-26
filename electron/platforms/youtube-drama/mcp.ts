import type { RegisterTools } from "@dramabridge/mcp-server";
import { z } from "zod";
import type {
  YoutubeAccount,
  YoutubeTask as Task,
} from "../../../src/platforms/youtube-drama/service";
import {
  youtubeTaskFailure,
  youtubeSafeDiagnostic,
} from "../../../src/platforms/youtube-drama/task-failure";

type Queue = { tasks: Task[]; settings: { paused: boolean } };
type Request = (
  route: string,
  body?: Record<string, import("@dramabridge/youtube-automation").Json>,
) => Promise<unknown>;
type Result = Record<string, unknown>;
const active = ["waiting", "downloading", "processing", "uploading"];
const taskId = z
  .string()
  .regex(/^[a-f0-9-]{1,64}$/)
  .describe("任务 ID，取自 youtube_list_tasks");
const taskIds = z.array(taskId).min(1).max(20).describe("按 ID 去重，最多 20 个");
const confirmed = z.literal(true).describe("确认执行所选任务操作");
const paging = {
  offset: z.int().nonnegative().default(0),
  limit: z.int().min(1).max(100).default(20),
};
const filters = {
  accountId: z.string().min(1).max(64).optional(),
  keyword: z.string().trim().min(1).max(120).optional().describe("剧名或标题包含的文字"),
};
type Filters = { accountId?: string; keyword?: string };
function page<T>(rows: T[], { offset, limit }: { offset: number; limit: number }) {
  return {
    total: rows.length,
    items: rows.slice(offset, offset + limit),
    nextOffset: offset + limit < rows.length ? offset + limit : null,
  };
}
function group<T>(rows: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length);
}
function counts(tasks: Task[]) {
  return Object.fromEntries(
    group(tasks, (t) => t.status).map(([status, rows]) => [status, rows.length]),
  );
}
function account(t: Task) {
  return t.payload.noUpload ? null : t.payload.accountId || "default";
}
function summary(t: Task) {
  const { resourceName, title, mode, uploadMethod } = t.payload;
  return {
    taskId: t.id,
    resourceName,
    title,
    mode,
    accountId: account(t),
    uploadMethod,
    status: t.status,
    stage: t.progress?.stage,
    percent: t.progress?.percent,
    retryAt: t.retry_at,
    autoRetryCount: t.auto_retry_count,
    created: t.created,
    updated: t.updated,
  };
}
function diagnostic(t: Task) {
  const f = youtubeTaskFailure(t);
  return (
    f && {
      code: f.code,
      title: youtubeSafeDiagnostic(f.title),
      reason: youtubeSafeDiagnostic(f.reason),
      action: youtubeSafeDiagnostic(f.action),
      stage: f.stage,
      exitCode: f.exitCode,
    }
  );
}
function validUrl(url?: string): url is string {
  return !!url && /^https:\/\/youtu\.be\/[a-zA-Z0-9_-]+$/.test(url);
}
function links(t: Task) {
  return [
    ...new Set(
      [...(t.result?.videoUrls ?? []), ...(t.result?.episodes ?? []).map((e) => e.videoUrl)].filter(
        validUrl,
      ),
    ),
  ];
}
function expected(t: Task) {
  return ["episodes", "episodes_mute"].includes(t.payload.mode ?? "")
    ? (t.result?.episodeCount ?? t.payload.episodeCount ?? null)
    : 1;
}
function needsUploadReview(t: Task) {
  return links(t).length > 0 || diagnostic(t)?.code === "BROWSER_UPLOAD_UNCONFIRMED";
}
function retryInfo(t: Task) {
  return {
    ...summary(t),
    failure: diagnostic(t),
    recordedLinks: links(t).length,
    completedEpisodes: t.result?.completedEpisodes,
    eligible: t.status === "failed" && !needsUploadReview(t),
    needsUploadReview: needsUploadReview(t),
    olderThan24h: Date.now() - Date.parse(t.updated) > 86400000,
  };
}

export function createYoutubeTools(
  request: Request,
  status: () => { running: boolean; starting?: boolean; installing?: boolean },
): RegisterTools {
  async function queue() {
    return (await request("/api/tasks")) as Queue;
  }
  async function list({ accountId, keyword }: Filters) {
    return (await queue()).tasks.filter(
      (t) =>
        (!accountId || account(t) === accountId) &&
        (!keyword ||
          [t.payload.resourceName, t.payload.title].some((s) =>
            s?.toLowerCase().includes(keyword.toLowerCase()),
          )),
    );
  }
  async function accounts() {
    const { accounts } = (await request("/api/accounts")) as { accounts: YoutubeAccount[] };
    return accounts.map(({ id, name, uploadMethod, authorized, browser }) => ({
      accountId: id,
      name,
      uploadMethod: uploadMethod ?? "api",
      authorized,
      ...(uploadMethod === "browser" && {
        channelId: browser?.channelId,
        channelName: browser?.channelName,
        needsLogin: browser?.needsLogin,
        busy: browser?.busy,
        checkedAt: browser?.checkedAt,
      }),
    }));
  }
  async function detail(id: string) {
    const t = (await request("/api/tasks/" + id)) as Task;
    if (t?.id !== id || t.status === "deleted") throw Error("任务不存在");
    return t;
  }
  async function each(ids: string[], run: (t: Task) => Promise<Result> | Result) {
    const items: Result[] = [];
    for (const id of new Set(ids)) {
      try {
        items.push(await run(await detail(id)));
      } catch {
        items.push({ taskId: id, error: "操作或读取未确认，请重新查询任务状态" });
      }
    }
    return { items };
  }
  // Share in-flight creation guards across the per-request MCP sessions.
  const creating = new Set<string>();
  return (server) => {
    function tool<S extends z.ZodRawShape>(
      name: string,
      description: string,
      shape: S,
      run: (args: z.output<z.ZodObject<S>>) => Promise<Result>,
      write = false,
    ) {
      const inputSchema = z.strictObject(shape);
      server.registerTool<never, typeof inputSchema>(
        "youtube_" + name,
        {
          description: "YouTube 传剧：" + description,
          inputSchema,
          annotations: {
            readOnlyHint: !write,
            ...(write && { destructiveHint: true, idempotentHint: false }),
          },
        },
        async (args) => {
          try {
            const data = await run(args);
            return {
              ...(data.error && typeof data.error === "string" ? { isError: true } : {}),
              structuredContent: data,
              content: [{ type: "text" as const, text: JSON.stringify(data) }],
            };
          } catch {
            return {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: "读取失败，请检查 YouTube 服务、任务 ID 和本机日志",
                },
              ],
            };
          }
        },
      );
    }
    const search = { ...filters, ...paging };
    tool("service_status", "查看服务启动和安装状态", {}, async () => {
      const { running, starting, installing } = status();
      return { running, starting, installing };
    });
    tool("queue_summary", "查看队列暂停状态和最近 500 条的状态及阶段分布", {}, async () => {
      const { settings, tasks } = await queue();
      return {
        running: status().running,
        paused: settings.paused,
        total: tasks.length,
        counts: counts(tasks),
        stages: group(
          tasks.filter((t) => active.includes(t.status)),
          (t) => t.progress?.stage || t.status,
        ).map(([stage, rows]) => ({
          stage,
          count: rows.length,
          oldestUpdate: rows.map((t) => t.updated).sort()[0],
        })),
        pendingRetries: tasks.filter((t) => t.status === "queued" && t.retry_at).length,
      };
    });
    tool(
      "list_tasks",
      "检索最近 500 条任务，可按状态、账号或剧名筛选",
      {
        ...search,
        status: z
          .enum(["queued", ...active, "paused", "completed", "failed", "cancelled"])
          .optional(),
      },
      async (a) =>
        page((await list(a)).filter((t) => !a.status || a.status === t.status).map(summary), a),
    );
    tool(
      "list_failed_tasks",
      "列出失败剧、原因和重试信息，可按错误码筛选",
      {
        ...search,
        code: z.string().max(100).optional(),
      },
      async (a) =>
        page(
          (await list(a))
            .filter((t) => t.status === "failed")
            .map(retryInfo)
            .filter((t) => !a.code || t.failure?.code === a.code),
          a,
        ),
    );
    tool("failure_summary", "按错误码汇总失败数量、处理建议和示例任务", filters, async (a) => {
      const failed = (await list(a))
        .filter((t) => t.status === "failed")
        .map((t) => ({ id: t.id, failure: diagnostic(t) }));
      return {
        groups: group(failed, (t) => t.failure?.code ?? "unknown").map(([code, rows]) => ({
          code,
          count: rows.length,
          example: rows[0].failure,
          taskIds: rows.slice(0, 5).map((r) => r.id),
        })),
      };
    });
    tool("pending_retries", "按计划重试时间查看自动重试队列", search, async (a) =>
      page(
        (await list(a))
          .filter((t) => t.status === "queued" && t.retry_at)
          .sort((x, y) => Date.parse(x.retry_at!) - Date.parse(y.retry_at!))
          .map((t) => ({
            ...summary(t),
            retryStage: t.progress?.retryStage,
            retryLimit: t.progress?.retryLimit,
          })),
        a,
      ),
    );
    tool(
      "stale_tasks",
      "查找长时间未更新的活动任务，仅提示疑似卡住",
      {
        ...search,
        minutes: z.int().min(1).max(10080).default(30),
      },
      async (a) =>
        page(
          (await list(a))
            .filter(
              (t) =>
                active.includes(t.status) &&
                Date.now() - Date.parse(t.updated) >= a.minutes * 60000,
            )
            .map(summary),
          a,
        ),
    );
    tool("duplicate_tasks", "按同账号、剧名和模式查找可能重复上传的任务", search, async (a) =>
      page(
        group(
          (await list(a)).filter((t) => !t.payload.noUpload && t.status !== "cancelled"),
          (t) =>
            JSON.stringify([
              account(t),
              t.payload.resourceName.trim().toLowerCase(),
              t.payload.mode ?? "merge",
            ]),
        )
          .filter(([, rows]) => rows.length > 1)
          .map(([, rows]) => ({
            ...summary(rows[0]),
            count: rows.length,
            taskIds: rows.map((t) => t.id),
          })),
        a,
      ),
    );
    tool("list_accounts", "列出上传账号、频道及本地授权状态", paging, async (a) =>
      page(await accounts(), a),
    );
    tool("account_workload", "按上传账号统计任务状态和活动数量", search, async (a) =>
      page(
        group(
          (await list(a)).filter((t) => !t.payload.noUpload),
          (t) => account(t)!,
        ).map(([accountId, rows]) => ({
          accountId,
          counts: counts(rows),
          active: rows.filter((t) => active.includes(t.status)).length,
        })),
        a,
      ),
    );
    tool(
      "authorization_issues",
      "找出上传账号缺失、未授权或需要重新登录的未完成任务",
      search,
      async (a) => {
        const byId = new Map((await accounts()).map((r) => [r.accountId, r]));
        return page(
          (await list(a))
            .filter((t) => !t.payload.noUpload && !["completed", "cancelled"].includes(t.status))
            .flatMap((t) => {
              const item = byId.get(account(t)!);
              return item?.authorized && !item.needsLogin
                ? []
                : [
                    {
                      ...summary(t),
                      issue: !item ? "账号不存在" : item.needsLogin ? "需要重新登录" : "未授权",
                    },
                  ];
            }),
          a,
        );
      },
    );
    tool("task_detail", "查询传剧选项、处理进度和上传结果概况", { taskId }, async (a) => {
      const t = await detail(a.taskId);
      const {
        privacy,
        compress,
        fast,
        noUpload,
        rightsManagement,
        contentIdMatching,
        episodeCount,
      } = t.payload;
      const {
        transferredBytes,
        totalBytes,
        elapsedSeconds,
        episodeIndex,
        completedItems,
        totalItems,
      } = t.progress ?? {};
      return {
        ...summary(t),
        privacy,
        compress,
        fast,
        noUpload,
        rightsManagement,
        contentIdMatching,
        episodeCount,
        transferredBytes,
        totalBytes,
        elapsedSeconds,
        episodeIndex,
        completedItems,
        totalItems,
        completedEpisodes: t.result?.completedEpisodes,
        recordedLinks: links(t).length,
      };
    });
    tool("diagnose_failure", "查询失败阶段、原因和修复建议", { taskId }, async (a) => {
      const t = await detail(a.taskId);
      return { ...summary(t), failure: diagnostic(t) };
    });
    tool("task_timings", "查看各阶段耗时、运行次数和结果", { taskId }, async (a) => {
      const t = await detail(a.taskId);
      return { taskId: t.id, timings: t.timings ?? null };
    });
    tool(
      "list_episodes",
      "分页查看分集处理进度和链接，可按分集状态过滤",
      {
        taskId,
        ...paging,
        status: z.string().max(50).optional(),
      },
      async (a) =>
        page(
          ((await detail(a.taskId)).result?.episodes ?? [])
            .filter((e) => !a.status || a.status === e.status)
            .map(({ index, title, status, stage, percent, videoUrl }) => ({
              index,
              title,
              status,
              stage,
              percent,
              videoUrl: validUrl(videoUrl) ? videoUrl : undefined,
            })),
          a,
        ),
    );
    tool("video_links", "分页导出任务已记录的去重视频链接", { taskId, ...paging }, async (a) =>
      page(links(await detail(a.taskId)), a),
    );
    tool("missing_links", "检查已完成上传的链接数量缺口，需在频道核实", search, async (a) =>
      page(
        (await list(a))
          .filter((t) => !t.payload.noUpload && t.status === "completed")
          .map((t) => ({ ...summary(t), expected: expected(t), recorded: links(t).length }))
          .filter((r) => r.recorded < (r.expected ?? 1)),
        a,
      ),
    );
    tool(
      "preview_retry",
      "预览失败剧重试资格和已有成果。超过24小时重试可能清理临时文件",
      { taskIds },
      async (a) => ({
        running: status().running,
        paused: (await queue()).settings.paused,
        ...(await each(a.taskIds, retryInfo)),
      }),
    );
    tool("partial_uploads", "查找已有视频链接但未完成的任务，重试前核对频道", search, async (a) =>
      page(
        (await list(a))
          .filter((t) => !t.payload.noUpload && t.status !== "completed" && links(t).length)
          .map((t) => ({ ...summary(t), recorded: links(t).length, expected: expected(t) })),
        a,
      ),
    );
    tool(
      "batch_status",
      "按多个 ID 跟踪任务，支持查询最近 500 条之外的任务",
      { taskIds },
      async (a) => each(a.taskIds, summary),
    );

    tool(
      "create_task",
      "将百度网盘短剧加入上传队列。先用 youtube_list_accounts 选择已授权频道。默认合并人声版、私享。浏览器仅上传时不支持自定义标题、描述、标签或可见性。",
      {
        confirmed,
        resourceName: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .regex(/^[^<>:"/\\|?*\p{Cc}]+$/u),
        shareText: z
          .string()
          .trim()
          .max(4096)
          .regex(/https?:\/\/pan\.baidu\.com\/s\/\S+/)
          .describe("百度网盘分享链接及提取码"),
        accountId: z.string().regex(/^(default|[a-f0-9]{32})$/),
        mode: z
          .enum(["merge", "mute", "episodes", "episodes_mute"])
          .default("merge")
          .describe("依次为合并人声、合并静音、逐集人声、逐集静音"),
        episodeCount: z.int().min(1).max(10000).optional(),
        privacy: z.enum(["private", "unlisted", "public"]).default("private"),
        title: z.string().trim().max(100).optional(),
        description: z.string().max(5000).default(""),
        tags: z.array(z.string().trim().min(1)).max(500).default([]),
        compress: z.boolean().default(false),
        rightsManagement: z.boolean().default(false),
        contentIdMatching: z.boolean().default(false),
        allowDuplicate: z
          .boolean()
          .optional()
          .describe("确认同频道同名同模式仍需新建，失败剧优先重试"),
      },
      async ({ confirmed: _confirmed, allowDuplicate, ...input }) => {
        if (!status().running) return { error: "请先启动 YouTube 服务" };
        const target = (await accounts()).find((a) => a.accountId === input.accountId);
        if (!target?.authorized || target.needsLogin) return { error: "请选择已授权的上传账号" };
        const uploadMethod = target.uploadMethod;
        if (input.tags.join(",").length > 500) return { error: "标签总长度不得超过 500 字符" };
        if (input.compress && !input.mode.endsWith("mute")) return { error: "仅静音模式支持压缩" };
        if (input.rightsManagement && uploadMethod !== "browser")
          return { error: "版权维护仅适用于浏览器上传" };
        if (input.contentIdMatching && !input.rightsManagement)
          return { error: "Content ID 匹配需要启用版权维护" };
        const transferOnly = uploadMethod === "browser" && !input.rightsManagement;
        const title = input.title || input.resourceName;
        if (title !== input.resourceName && (transferOnly || input.mode.startsWith("episodes")))
          return { error: "浏览器仅上传或逐集模式使用剧名作为标题" };
        if (transferOnly && (input.privacy !== "private" || input.tags.length || input.description))
          return { error: "浏览器仅上传模式使用私享且不填写标签和描述" };
        const key = JSON.stringify([input.accountId, input.resourceName.toLowerCase(), input.mode]);
        if (creating.has(key)) return { error: "同名任务正在创建，请稍后查询" };
        creating.add(key);
        try {
          const { tasks, settings } = await queue();
          const duplicate = tasks.find(
            (t) =>
              account(t) === input.accountId &&
              t.status !== "cancelled" &&
              (t.payload.mode ?? "merge") === input.mode &&
              t.payload.resourceName.trim().toLowerCase() === input.resourceName.toLowerCase(),
          );
          if (duplicate && !allowDuplicate)
            return { error: "发现同名任务，请先核对或重试原任务", existing: summary(duplicate) };
          const created = (await request("/api/tasks", {
            ...input,
            title,
            uploadMethod,
            noUpload: false,
            fast: false,
            episodeCount: input.episodeCount ?? null,
          })) as Task;
          return { ...summary(created), privacy: input.privacy, paused: settings.paused };
        } catch {
          return { error: "未确认创建结果，请先查询任务列表，再检查运行环境、剧名和账号" };
        } finally {
          creating.delete(key);
        }
      },
      true,
    );
    function control(
      name: string,
      label: string,
      action: "retry" | "pause" | "resume" | "cancel",
      allowed: string[],
      batch = true,
    ) {
      const review = {
        uploadReviewed: z
          .boolean()
          .optional()
          .describe("已核对频道，允许重试已有链接或上传结果待核对的任务，默认跳过"),
      };
      async function execute(ids: string[], uploadReviewed = false) {
        if (!status().running) return { applied: 0, error: "请先启动 YouTube 服务" };
        const { items } = await each(ids, async (t) => {
          if (!allowed.includes(t.status)) return { taskId: t.id, status: t.status, skipped: true };
          if (action === "retry" && !uploadReviewed && needsUploadReview(t)) {
            return {
              taskId: t.id,
              status: t.status,
              skipped: true,
              reason: "请先核对频道，可能已有上传结果",
              recordedLinks: links(t).length,
            };
          }
          const changed = (await request("/api/tasks/" + t.id + "/" + action, {})) as Task;
          if (
            changed?.id !== t.id ||
            changed.status !==
              (action === "pause" ? "paused" : action === "cancel" ? "cancelled" : "queued")
          )
            throw Error("任务操作未确认");
          return { taskId: t.id, previous: t.status, status: changed.status, applied: true };
        });
        return { applied: items.filter((item) => item.applied).length, items };
      }
      if (action !== "retry") {
        tool(name, label, { taskId, confirmed }, (a) => execute([a.taskId]), true);
        if (batch)
          tool(
            name + "_batch",
            "批量" + label + "，逐条返回结果",
            { taskIds, confirmed },
            (a) => execute(a.taskIds),
            true,
          );
        return;
      }
      tool(
        name,
        label,
        { taskId, confirmed, ...review },
        (a) => execute([a.taskId], a.uploadReviewed),
        true,
      );
      if (batch)
        tool(
          name + "_batch",
          "批量" + label + "，逐条返回结果",
          { taskIds, confirmed, ...review },
          (a) => execute(a.taskIds, a.uploadReviewed),
          true,
        );
    }
    control(
      "retry_failed",
      "重试失败剧，原任务重新排队。建议先用 youtube_preview_retry 核对链接",
      "retry",
      ["failed"],
    );
    control(
      "retry_cancelled",
      "将已取消的任务重新排队，超过24小时可能重新下载",
      "retry",
      ["cancelled"],
      false,
    );
    control("pause_task", "暂停排队或活动任务", "pause", ["queued", ...active]);
    control("resume_task", "将已暂停任务恢复到队列", "resume", ["paused"]);
    control("cancel_task", "取消尚在排队的任务，包含等待自动重试的任务", "cancel", ["queued"]);
  };
}

