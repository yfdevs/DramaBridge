import { randomUUID } from "node:crypto";
import type { RegisterTools } from "@dramabridge/mcp-server";
import { z } from "zod";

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
  let active: string | undefined;
  return (server, context) => {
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
            (background ? " 返回 jobId，每隔 5 秒使用 pdd_job 查询，不要重复领取。" : ""),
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
          if (action === "browser_visibility") return output(await run({ ...args, action }));
          if (active) throw Error("拼多多正在处理任务，请稍后再试");
          const request = { ...args, action };
          const jobId = randomUUID();
          active = jobId;
          const promise = Promise.resolve()
            .then(() => run(request))
            .finally(() => {
              active = undefined;
            });
          if (!background) return output(await promise);
          if (jobs.size >= 50) jobs.delete(jobs.keys().next().value!);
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
      "按剧名分页查作品管理「未通过」并核对短剧详情，返回剧级 auditStatus、mode、实际集号和原因。审核失败剧禁止单集补传替换。unresolved 是无法确定集号的作品，需核对。可传 title 缩小范围，next 非空时传 cursor 继续。剧级拒审无具体问题集时不要猜集号。",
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
      "按作品名识别集号，返回剧目、视频 ID、时长和问题。auditStatus 为剧目审核状态，2 为审核失败。mode 为 rebuild 时整剧重建，禁止单集补传替换。unbound 表示作品未出现在短剧详情。duplicates 是重号，unresolved 需核对。mismatches 列出旧记录集号与作品名的差异，previouslyApproved 是原 ID 已过审但无法补全名称的记录。本机可用 includeBindings 核查绑定和已上传作品的实际名称。",
      context.local ? { ...drama, includeBindings: z.boolean().optional() } : drama,
    );
    tool(
      "create_repair_task",
      "create",
      "将整部剧的问题集加入改剧列表。positions 可额外指定作品标题中的集号。保留已有进度，不自动发布。",
      { ...drama, positions: z.array(position).min(1).max(200).optional() },
    );
    if (!context.local) return;
    const binding = z.strictObject({ feedId: id, newId: id, position });
    const bindings = { ...drama, members: z.array(binding).min(1).max(500) };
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
      "复查整部剧全部待替换回执。按实际标题和同批回执校准错序 ID，请使用返回的 results 核对最新 newId。全部通过后返回协议和目标集序 order。不会修改平台。",
      bindings,
      true,
    );
    tool(
      "replace_episodes",
      "replace_batch",
      "一次提交整剧待替换集并回读。必须先核对复审返回的全部回执、集序和协议，并取得确认协议及实际替换的授权。禁止删除或重建。",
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
      "查询或控制指定改剧账号浏览器的显示/隐藏。省略 visible 查询，true 显示，false 隐藏；不重启、不刷新、不关闭标签，任务运行中也可调用。记住下次启动的显隐偏好。未运行时仅保存偏好，不启动队列。仅支持 Windows；真正无头的既有实例不能中途切换。",
      { accountKey: hash, visible: z.boolean().optional() });
    tool("cleanup_completed_drama", "cleanup_completed",
      "清理已全部替换完成或重建完成的剧的任务目录内本地视频、音频及图片素材。默认只预览文件数量、空间和 revision；用户授权清理后传 confirmed=true 及本次预览 revision。保留任务记录、修改方案、审核、视频 ID 和共享网盘缓存。清理不可撤销，复剪需重新下载；不操作平台。未完成、进行中或结果待核对的剧禁止清理。",
      { ...drama, confirmed: z.boolean().optional(), revision: hash.optional() });
    tool(
      "identify_blank_episodes",
      "discover_numbers",
      "下载无标题问题作品和网盘全集，按前中后三段音轨与所有母版比对。仅唯一匹配且集号无冲突时保存本地集号依据；不按列表位置猜号，不删除或发布。之后调用建任务补齐新识别的问题集，下载、剪辑并验收后才可交接。服务须已手动启动。",
      { ...drama },
      true,
    );
    tool("recover_repair_task", "recover_task",
      "核对已有失败任务的发布回执、完整替换集序和重建进度，确认后自动续跑原验收版本。沿用原重建授权，不重复未知结果的创建、删除或发布。空白作品与母版比对，内容拒绝记录到 recoveryIssues 供 Codex 剪辑复看。服务须已手动启动。",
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
      "逐部改剧首选。续办当前账号未完成的一部，否则查到首部有问题集的剧即建任务并下载。指定剧名单按顺序逐个传 target: {title: 完整剧名}，按剧名查作品管理未通过和短剧详情，按作品名识别集号，不用传集数。skipped 时记录原因并继续下一部。连续领取时 paused 列出本轮已暂停的剧及原因。结果含剧名、集号、拒因、原片 source 和成片目标 video。unresolved 非空时先处理可确认的原片，整剧暂停交接。保留所有视频。每集验收必须有修改方案。全剧问题集都验收后，用 pdd_handoff_episode 逐集交给应用。mode=rebuild 代表剧目审核失败，应用在交接齐后下载网盘全集、合并成片，核对后删除原失败剧并整剧重建绑定。其他剧批量补传。任一集失败或未完成则整剧暂停。交接齐即可领取下一部，无需等上传。empty 时结束。",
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
      "获取运行目录 runDataDir 和改剧目录 repairsDir 的绝对路径，以及按作品名查集号、整剧批量补传、失败剧重建和修改方案能力 repairCapabilities。",
      {},
    );
    tool(
      "list_repairs",
      "history",
      "按更新时间查看本机改剧记录、补传与审核状态。batch.waiting 是阻塞整剧上传的集号，batch.hold 说明未能核对的作品，batch.ready 表示本批已交接齐。rebuild 展示整剧重建进度与新剧 ID。editPlan 为实际方案，editEvidence 仅为历史文件比对。",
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
      "指定 position、feedId，传 keep 保留秒区间或 all 导出，短片自动同步慢放至约 30.6 秒，预览返回 speed 和实际时长。外部剪辑写入返回的 video 路径。每集填写 editPlan 记录原片时间、改动和原因。外部剪辑若未提供本版方案将无法验收。内置剪辑可自动记录保留区间及倍速。复看后另传 reviewed=sha 验收，不上传。",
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
      "为已验收的指定版本补录或更正实际修改方案，仅更新本机记录。需指定原视频 ID、集号、验收 sha 和具体修改说明。不会触发上传、删除或替换。",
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
      "逐集交接已复看验收的 ready 成片，按实际内容填写 declaration。handedOff=true 只确认本集交接。batch.waiting 列出未齐集号。应用等本剧全部问题集成功交接后再批量上传，任何一集失败或未完成都不上传。审核失败剧交接齐后会自动下载全集并核对，删除原失败剧，重新创建、发布和绑定。需确认用户同意重建。保留所有原片和成片。",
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
      "兼容旧版的交接入口。同样等待整剧交接齐。审核失败剧会先核对全集，删除原失败剧并重建，其他剧批量补传。优先使用 pdd_handoff_episode。",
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
        description: "查询本次应用运行中最近 50 条拼多多任务结果。",
        inputSchema: z.strictObject({ jobId: z.uuid() }),
      },
      ({ jobId }) => output(jobs.get(jobId) ?? { state: "unknown", jobId }),
    );
  };
}
