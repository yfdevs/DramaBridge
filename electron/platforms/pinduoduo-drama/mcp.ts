import { randomUUID } from "node:crypto";
import type { RegisterTools } from "@dramabridge/mcp-server";
import { z } from "zod";
import { auditReport } from "./audit-report";
import { coverIssues, repairDiagnosis } from "./repair-diagnosis";

const id = z.string().regex(/^[1-9]\d{0,24}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const owner = { accountKey: hash, uid: id };
const drama = { ...owner, topic: id };
const task = drama;
const position = z
  .number()
  .int()
  .positive()
  .max(100000)
  .describe("作品名称中的实际集号，例如「剧名-50」「剧名-第50集」均为 50。禁止按列表位置推算。");
const episode = { ...task, position, feedId: id };
const receipt = { ...episode, newId: id };

type Request = Record<string, unknown> & { action: string };
type Result = Record<string, unknown>;
type Runner = (request: Request) => Promise<Result>;

function output(result: Result) {
  return {
    structuredContent: result,
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
  };
}

export function createPddTools(run: Runner): RegisterTools {
  const jobs = new Map<string, Result>();
  return (server) => {
    function tool(
      name: string,
      action: string,
      description: string,
      shape: z.ZodRawShape,
      background = false,
    ) {
      server.registerTool(
        "pdd_" + name,
        {
          description:
            description +
            (background ? " 返回 jobId，用 pdd_job 查结果。" : ""),
          inputSchema: z.strictObject(shape),
        },
        async (args) => {
          if (action === "paths")
            return output({
              ...(await run({ ...args, action })),
              repairCapabilities: {
                titleLookup: true,
                batchUpload: true,
                rebuildRejected: true,
                editPlans: true,
              },
            });
          if (action === "history") return output(await run({ ...args, action }));
          if (action === "diagnose" || action === "cover_issues") {
            const history = await run({ action: "history" });
            if (action === "cover_issues") return output(coverIssues(history.rows as Parameters<typeof coverIssues>[0], args));
            return output(repairDiagnosis(history.rows as Parameters<typeof repairDiagnosis>[0], args));
          }
          if (["worker_status", "worker_start", "worker_stop"].includes(action)) return output(await run({ action }));
          if (action === "browser_visibility") return output(await run({ ...args, action }));
          const request = { ...args, action };
          if (background && jobs.size >= 50) {
            const finished = [...jobs].find(([, job]) => job.state !== "running");
            if (!finished) throw Error("拼多多后台任务已满，请稍后再试");
            jobs.delete(finished[0]);
          }
          const promise = Promise.resolve().then(() =>
            action === "audit_report" ? auditReport(run, args) : run(request));
          if (!background) return output(await promise);
          const jobId = randomUUID();
          jobs.set(jobId, { jobId, action, state: "running" });
          void promise.then(
            (result) => jobs.set(jobId, { jobId, action, state: "completed", result }),
            (error) =>
              jobs.set(jobId, { jobId, action, state: "failed", error: String(error.message) }),
          );
          return output({ jobId, state: "running" });
        },
      );
    }
    tool(
      "accounts",
      "accounts",
      "读取 DramaBridge 已启用的拼多多账号。使用 accountKey 查询剧目获取 uid。",
      {},
    );
    tool(
      "list_dramas",
      "list",
      "按标题检索或按页获取短剧，返回剧级 auditStatus 和 mode。审核失败为 2，必须整剧重建。下页传 next 作为 cursor。",
      {
        ...owner,
        uid: id.optional(),
        title: z.string().trim().min(1).max(160).optional(),
        cursor: z.string().min(1).max(4096).optional(),
      },
    );
    tool(
      "find_problem_dramas",
      "find",
      "分页查询未通过作品与问题集。next 用作下一页 cursor。unresolved 需核对，剧级失败不能按单集补传。",
      {
        accountKey: hash,
        uid: id.optional(),
        title: z.string().trim().min(1).max(160).optional(),
        cursor: z.string().min(1).max(4096).optional(),
      },
    );
    tool(
      "get_drama",
      "get",
      "按作品名核对集号、视频 ID 和拒因，更新本地审核信息。auditStatus=2 为整剧失败。unbound 表示未绑定，duplicates 为重号，unresolved 待核实。可用 includeBindings 查绑定。",
      { ...drama, includeBindings: z.boolean().optional() },
    );
    tool(
      "create_repair_task",
      "create",
      "将整部剧的问题集加入改剧列表。positions 可额外指定作品标题中的集号。保留已有进度，不自动发布。",
      { ...drama, positions: z.array(position).min(1).max(200).optional() },
    );
    const page = { offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(200).optional() };
    const uploadTask = { accountKey: hash, accountTaskId: z.int().positive() };
    tool("list_upload_issues", "upload_issues",
      "只读。查询指定账号普通上传的失败和待确认任务。与改剧补传队列分开。返回任务 ID、批次、断点、失败原因和版本。",
      { accountKey: hash, ...page }, true);
    tool("inspect_publish_batch", "inspect_publish_batch",
      "只读。用浏览器核对普通上传待确认批次，检查剧 ID、完整集序、视频 ID、发布时间。只有 canConfirm 为真才返回确认凭证。",
      uploadTask, true);
    tool("confirm_publish_batch", "confirm_publish_batch",
      "在用户授权处理上传后，用刚核对的 proof 和 batchNo 再查一次平台，确认该批已发布。可能续传下一批，不再发布本批。不能据缺失回执确认未发布。",
      { ...uploadTask, batchNo: z.int().positive(), proof: hash, confirmed: z.literal(true) }, true);
    tool("retry_failed_upload", "retry_failed_upload",
      "用户授权续传后，仅将单条 retryable 的普通失败任务恢复到就绪。传 list_upload_issues 返回的 revision。待确认批次禁止重试。",
      { ...uploadTask, revision: hash, confirmed: z.literal(true) }, true);
    tool("inspect_bound_videos", "bound_videos",
      "只读。用浏览器读取指定平台剧 ID 当前绑定的完整集序、视频 ID、发布时间、单集状态码和拒因。重建后传新剧 ID。",
      drama, true);
    tool("inspect_repair_receipts", "inspect_receipts",
      "只读。用原剧 ID 在作品管理按视频 ID、剧集名与提交时间检查改剧补传回执。返回待确认批次、候选新视频和冲突原因。",
      drama, true);
    tool("confirm_repair_receipts", "confirm_receipts",
      "在用户授权恢复后传 inspect_repair_receipts 返回的 time 和 revision。重新查作品并整批核对，唯一匹配才写入本机已提交回执。后台可继续查审替换，不重复上传。",
      { ...drama, time: z.int().positive(), revision: hash, confirmed: z.literal(true) }, true);
    tool("audit_report", "audit_report",
      "只读。仅查本机改剧记录，按达人和重建后的剧 ID 去重。只对完成替换或重建的剧查平台整剧审核。inProgress 单列未完成的剧。summary.decidedPassPercent 只算通过和失败，核对 errors 及 missing。auditStatus 仅筛选明细，0 待完结、1 通过、2 失败、3 审核中。",
      { accountKey: hash.optional(), scope: z.literal("repairs").optional(),
        auditStatus: z.int().optional(), ...page }, true);
    tool("repair_diagnosis", "diagnose", "只读诊断改剧队列，返回阻塞原因、版本、授权状态和建议工具。默认列出未完成任务。用原剧 ID 查询重建进度。不会启动服务或提交。",
      { accountKey: hash.optional(), uid: id.optional(), topic: id.optional(), includeCompleted: z.boolean().optional(), ...page });
    tool("repair_logs", "repair_logs", "只读查询最近三个改剧日志文件，可按剧名、短剧 ID、trace 或错误关键词过滤，最新在前。", {
      query: z.string().max(120).optional(), level: z.enum(["info", "warn", "error"]).optional(),
      limit: z.number().int().min(1).max(100).default(30),
    });
    tool("repair_service_status", "worker_status", "查询改剧服务的运行、忙碌、自动重试状态和需检查登录的账号数。", {});
    tool("start_repair_service", "worker_start", "启动全局改剧队列，应用重启后在同一运行目录自动恢复，会处理所有账号已有任务，包括自动上传、空剧缺集网盘补传、替换、封面修复和已授权重建。仅在用户授权启动全局队列时调用。",
      { confirmed: z.literal(true) });
    tool("stop_repair_service", "worker_stop", "停止整个改剧队列并取消自动恢复，当前任务收尾，不撤回已提交请求。需确认用户要求停止。",
      { confirmed: z.literal(true) });
    tool("review_drama", "review_drama", "已完成改剧后按原剧 ID 查最新剧级审核并更新本机记录。已重建的剧自动核对新剧 ID，不提交平台修改。", drama, true);
    tool("queue_rebuild", "queue_rebuild",
      "仅用于平台审核失败且尚未重建的任务。先核对作品，按实际集号升序提交全部已验收或已单独过审的成片版本及真实内容声明。须明确获得删除原剧并重建的授权。软件复核全集后删除原剧，不可撤销。已开始的重建用 pdd_recover_repair_task。",
      { ...drama, confirmed: z.literal(true), batch: z.array(z.strictObject({
        position, feedId: id, sha: hash, declaration: z.int().min(1).max(4),
      })).min(1).max(100000) }, true);

    const binding = z.strictObject({ feedId: id, newId: id, position });
    const bindings = { ...drama, members: z.array(binding).max(500) };
    tool(
      "correct_episode_numbers",
      "correct_numbers",
      "只更正本地已补传作品的旧集号，需提供旧集号 from、实际集号 position、原视频 ID、旧回执 ID 和验收 sha。核对全部错号、原片名或母版音轨和旧回执。原有成片与旧回执保留。过审成片需重新交接，被拒成片需重剪验收。不会修改平台。",
      {
        ...drama,
        changes: z
          .array(binding.extend({ from: position, sha: hash }))
          .min(1)
          .max(500),
      },
      true,
    );
    tool(
      "review_bindings",
      "review_bindings",
      "核对全剧回执，以 results 中的 newId 为准。无本地任务的待完结空剧传 members=[]，按集号匹配可绑定的过审作品。缺集返回 missing，齐全后返回协议和 order，不修改平台。",
      bindings,
      true,
    );
    tool(
      "replace_episodes",
      "replace_batch",
      "批量替换或为空剧绑定已有过审作品并回读。须获绑定或替换及协议授权，沿用 pdd_review_bindings 核准的 members、集序和协议。不会删除或重建。",
      {
        ...bindings,
        version: z.string().min(1).max(100),
        ids: z.array(z.number().int().positive()).length(2),
        agreed: z.literal(true),
        order: z.array(id).min(1).max(100000),
      },
      true,
    );
    tool(
      "verify_uploads",
      "verify_uploads",
      "本地核对审查中、已过审或已绑定的补传内容。根据原视频 ID、补传回执、实际集号和验收 sha，从作品管理下载对应视频并分段比较音轨。保留核对文件，不修改平台，不代替复审。",
      {
        ...drama,
        members: z
          .array(binding.extend({ sha: hash }))
          .min(1)
          .max(50),
      },
      true,
    );
    tool(
      "check_reference_videos",
      "references",
      "按剧名从飞书和百度网盘下载指定集的母版，与指定原视频 ID 的音轨分段核对。只有匹配成功才为无标题作品补充本地集号依据。保留文件，不发布、不修改平台。",
      {
        ...drama,
        matches: z
          .array(z.strictObject({ feedId: id, position }))
          .min(1)
          .max(30),
      },
      true,
    );
    tool("browser_visibility", "browser_visibility",
      "Windows 改剧浏览器显隐。省略 visible 查询，传布尔值设置并记住偏好。不会启动队列或重启浏览器，真正无头实例不可切换。",
      { accountKey: hash, visible: z.boolean().optional() });
    tool("cleanup_completed_drama", "cleanup_completed",
      "清理已全部替换完成或重建完成的剧的任务目录内本地视频、音频及图片素材。默认只预览文件数量、空间和 revision；用户授权清理后传 confirmed=true 及本次预览 revision。保留任务记录、修改方案、审核、视频 ID 和共享网盘缓存。清理不可撤销，复剪需重新下载；不操作平台。未完成、进行中或结果待核对的剧禁止清理。",
      { ...drama, confirmed: z.boolean().optional(), revision: hash.optional() });
    tool(
      "identify_blank_episodes",
      "discover_numbers",
      "下载无标题作品和网盘全集，按音轨唯一匹配后记录本地集号依据。需开启改剧服务，不发布。",
      { ...drama },
      true,
    );
    tool("recover_repair_task", "recover_task",
      "核对已有失败任务的发布回执、完整替换集序和重建进度，确认后自动续跑原验收版本。沿用原重建授权，不重复未知结果的创建、删除或发布。空白作品与母版比对，内容拒绝记录到 recoveryIssues 供 Codex 剪辑复看。需开启改剧服务。",
      { ...drama }, true);
    tool("list_cover_issues", "cover_issues",
      "只读列出本机改剧封面问题，含视频已处理完的剧。按 nextTool 逐剧操作。saved 是已保存，不能据此判断过审或再次拒审。includeSaved 可查历史版本信息。",
      { accountKey: hash.optional(), uid: id.optional(), topic: id.optional(), includeSaved: z.boolean().optional(),
        offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(100).optional() });
    tool("renew_drama_cover", "renew_cover",
      "已保存的封面再次被拒时，传 pdd_list_cover_issues 返回的 expectedSha 和 confirmed=true。核对原剧、当前封面、集序和最新拒因后，自动生成、复看、保存另一版。仅限已授权换封面的剧。审核中或版本变化时停止，不重复提交。服务须已启动。",
      { ...drama, expectedSha: hash, confirmed: z.literal(true) }, true);
    tool("inspect_drama_cover", "inspect_cover",
      "打开原剧详情读取顶部审核提示，包括视频回执未暴露的封面或标题问题。不修改平台，保存封面拒因到改剧列表。",
      { ...drama }, true);
    tool("repair_drama_cover", "repair_cover",
      "确认封面拒审后，从飞书读取简介，用全局 AI 配置生成并复看 3:4 封面，替换并保存到原剧。保留集序，结果不明只回读。需开启改剧服务。",
      { ...drama }, true);
    tool(
      "check_login",
      "check_login",
      "独立启动或复用账号浏览器，核对拼多多登录身份、达人和上传权限。不会启动传剧队列。",
      { accountKey: hash },
      true,
    );
    tool(
      "open_login",
      "login",
      "打开所选改剧账号的登录窗口，供用户完成登录或验证。打开不等于已登录，完成后用 pdd_check_login 核对。",
      { accountKey: hash },
    );
    tool(
      "next_repair",
      "next",
      "续办或领取一部问题剧并下载原片。指定剧名用 target.title，省略 target 自动查找。返回实际集号、文件路径及暂停原因。skipped 表示跳过，empty 表示无可领取项。",
      {
        accountKey: hash,
        target: z
          .union([
            z.strictObject({ title: z.string().trim().min(1).max(160) }),
            z.strictObject({ ...drama, positions: z.array(position).min(1).max(200).optional() }),
          ])
          .optional(),
      },
      true,
    );
    tool(
      "get_runtime_paths",
      "paths",
      "查询本机 runDataDir、repairsDir、repairCapabilities 和 repairService。",
      {},
    );
    tool(
      "list_repairs",
      "history",
      "查询本机改剧进度。batch.waiting 为未齐集号，hold 为阻塞原因，ready 为交接齐。rebuild 记录重建进度。editEvidence 仅为文件比对。",
      {},
    );
    tool(
      "download_videos",
      "download",
      "下载并校验问题集原片。按 results 逐集查看结果，download_failed 的集可用 positions 单独重试。",
      {
        ...task,
        positions: z
          .array(position)
          .min(1)
          .max(200)
          .refine((a) => new Set(a).size === a.length)
          .optional(),
      },
      true,
    );
    tool(
      "prepare_drama",
      "prepare",
      "按集导出预览，keep 为保留秒区间或 all，外部成片省略 keep。复看后传 reviewed=sha 验收。普通剧验收后可能自动交接，仅剪辑时停在预览。",
      {
        ...task,
        position: position.optional(),
        feedId: id.optional(),
        reviewed: hash.optional(),
        editPlan: z
          .string()
          .trim()
          .min(1)
          .max(2000)
          .optional()
          .describe(
            "该集实际修改方案，写明原片时间段、具体改动和原因。随预览或验收提交，须指定 position 和 feedId。",
          ),
        keep: z
          .union([
            z.literal("all"),
            z
              .array(
                z
                  .array(z.number().nonnegative())
                  .length(2)
                  .refine(([start, end]) => end! > start!, "结束秒数必须大于开始秒数"),
              )
              .min(1)
              .max(100),
          ])
          .optional(),
      },
      true,
    );
    tool(
      "record_edit_plan",
      "record_plan",
      "按验收 sha 补录或更正本地修改方案。普通剧补齐方案后后台可能自动交接。",
      { ...episode, sha: hash, editPlan: z.string().trim().min(1).max(2000) },
    );
    tool(
      "episode_status",
      "status",
      "按原视频 ID 和实际集号查询修改方案、成片 sha、剧级审核状态和发布或重建进度。editEvidence 仅为历史文件比对。",
      episode,
    );
    tool(
      "handoff_episode",
      "handoff",
      "交接已验收的 ready 版本，declaration 按实际内容填写。handedOff 仅确认本集。全部问题集交接齐后后台可批量上传或按授权删除原失败剧并重建。",
      {
        ...episode,
        sha: hash,
        declaration: z.number().int().min(1).max(4),
        allowRebuild: z
          .boolean()
          .optional()
          .describe(
            "默认 false，仅普通补传。仅在用户已授权删除原失败剧并重建时，给这部剧的每集传 true。",
          ),
      },
    );
    tool(
      "upload_episode",
      "handoff",
      "兼容旧版的交接入口，优先用 pdd_handoff_episode。重建会删除原失败剧，须有明确授权。",
      {
        ...episode,
        sha: hash,
        declaration: z.number().int().min(1).max(4),
        allowRebuild: z
          .boolean()
          .optional()
          .describe(
            "默认 false，仅普通补传。仅在用户已授权删除原失败剧并重建时，给这部剧的每集传 true。",
          ),
      },
      true,
    );
    tool(
      "retry_upload_batch",
      "retry",
      "仅重试发布前明确失败的同批次补传。先按作品管理核实本批没有发布回执。指定其中一集及其验收 sha，其他成片沿用已确认的声明。禁止重建和删除。",
      {
        ...episode,
        sha: hash,
        declaration: z.number().int().min(1).max(4),
        allowRebuild: z.literal(false),
      },
    );
    tool("review_episode", "review", "复查补传回执，审核通过后返回当前替换协议。", receipt, true);
    tool(
      "replace_episode",
      "replace",
      "按视频 ID 和作品集号真实替换。缺集仅在可确认空位时插入。须明确授权并确认复审返回的协议及顺序，成功后回读验证。",
      {
        ...receipt,
        version: z.string().min(1).max(100),
        ids: z.array(z.number().int().positive()).length(2),
        agreed: z.literal(true),
      },
      true,
    );
    server.registerTool(
      "pdd_job",
      {
        description: "按 jobId 每 5 秒查询本次调用，结束后读取 result 或 error。completed 不表示平台审核通过。",
        inputSchema: z.strictObject({ jobId: z.uuid() }),
      },
      ({ jobId }) => output(jobs.get(jobId) ?? { state: "unknown", jobId }),
    );
  };
}
