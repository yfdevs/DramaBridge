import type { listEpisodeHistory } from "@dramabridge/pinduoduo-drama-automation";

type Drama = Awaited<ReturnType<typeof listEpisodeHistory>>[number] & { activeAction?: string };

function coverAction(d: Drama) {
  const state = d.coverRepair;
  if (state?.stage === "title_rejected") return null;
  if (state?.stage === "saving") return "pdd_repair_drama_cover";
  if (state?.stage === "saved")
    return d.coverIssue && (d.coverCheckedAt ?? 0) > state.updatedAt
      ? "pdd_renew_drama_cover" : null;
  if (d.coverIssue || state) return "pdd_repair_drama_cover";
  return /封面|海报/.test(d.dramaAuditReason ?? "") ? "pdd_inspect_drama_cover" : null;
}

export function coverIssues(rows: Drama[], args: Record<string, unknown>) {
  const matches = rows.filter(d => (!args.accountKey || args.accountKey === d.accountKey) &&
    (!args.uid || args.uid === d.uid) && (!args.topic || args.topic === d.topic) &&
    (d.coverRepair?.stage === "title_rejected" || coverAction(d) || (args.includeSaved && d.coverRepair?.stage === "saved")));
  const offset = Number(args.offset ?? 0), limit = Number(args.limit ?? 30);
  return { total: matches.length, nextOffset: offset + limit < matches.length ? offset + limit : null,
    rows: matches.slice(offset, offset + limit).map(d => ({
      accountKey: d.accountKey, uid: d.uid, topic: d.topic, title: d.title,
      reason: d.coverRepair?.rejection ?? d.coverIssue ?? d.dramaAuditReason, checkedAt: d.coverCheckedAt, note: d.coverNote,
      stage: d.coverRepair?.stage, expectedSha: d.coverRepair?.sha, file: d.coverRepair?.file,
      activeAction: d.activeAction, nextTool: d.activeAction ? null : coverAction(d),
    })) };
}

export function diagnoseRepair(d: Drama) {
  const rows = d.episodes;
  const base = { accountKey: d.accountKey, uid: d.uid, topic: d.topic, title: d.title,
    auditStatus: d.auditStatus, dramaAuditStatus: d.dramaAuditStatus, dramaAuditTopic: d.dramaAuditTopic,
    checkedAt: d.dramaAuditCheckedAt, auditReason: d.dramaAuditReason, rebuild: d.rebuild,
    batch: d.batch, recovery: d.recoveryNote, activeAction: d.activeAction };
  function plan(reason: string, nextTool: string | null, automatic = false) {
    return { ...base, reason, nextTool, automatic };
  }
  if (d.activeAction) return plan("后台正在处理，等待当前操作完成", null, true);
  if (d.coverRepair?.stage === "title_rejected") return plan(d.coverNote ?? "剧名需修改，已暂停本剧自动处理", null);
  const cover = coverAction(d);
  if (cover) return plan(d.coverRepair?.stage === "saving" ? "仅核对封面保存回执" :
    "核对当前封面拒因，保留原视频和集序", cover);
  if (rows.length && rows.every(e => ["rebuilt", "replaced"].includes(e.stage)))
    return plan("已完成替换或重建，可复查剧级审核", "pdd_review_drama", true);
  const changed = rows.filter(e => e.versionConflict);
  if (changed.length) return plan("成片有变化，核对新版并重新复看验收", "pdd_prepare_drama");
  if (rows.some(e => e.stage === "sending"))
    return plan("补传回执待核对，禁止重复提交", "pdd_inspect_repair_receipts", true);
  if (rows.some(e => e.stage === "replacing"))
    return plan("替换回执待核对，禁止重复提交", "pdd_recover_repair_task", true);
  if (d.batch.hold) return plan(d.batch.hold, "pdd_get_drama");
  if (d.rebuild?.awaitingBinding || d.rebuild?.phase === "creating")
    return plan("核对原重建任务，禁止重复创建或发布", "pdd_recover_repair_task", true);
  if (rows.some(e => e.stage === "upload_failed" && /PINDUODUO_DRAMA_CREATE_REJECTED:.*短剧名称不符合要求/.test(e.note ?? "")))
    return plan("平台拒绝原剧名，已保留任务，需确认新剧名后再处理", null);
  if (rows.some(e => e.stage === "upload_failed"))
    return plan("核对失败原因和历史回执后再恢复", "pdd_recover_repair_task", true);
  if (rows.some(e => e.stage === "queued")) return plan("按集下载原片", "pdd_download_videos");
  if (rows.some(e => ["downloaded", "rejected"].includes(e.stage)) || d.recoveryState === "editing")
    return plan("需要剪辑、复看并验收新版本", "pdd_prepare_drama");
  if (rows.some(e => e.stage === "ready" && (!e.editPlan || e.editPlanSha !== e.sha)))
    return plan("需补录本版实际修改方案", "pdd_record_edit_plan");
  if (rows.some(e => ["accepted", "review"].includes(e.stage)))
    return plan("等待平台单集审核", "pdd_review_episode", true);
  if (!d.rebuild && d.auditStatus === 2 && rows.some(e => !e.allowRebuild) &&
      rows.every(e => ["ready", "pending_upload", "approved"].includes(e.stage) && e.sha))
    return plan("须核对作品、确认每集声明并授权删除原失败剧后重建", "pdd_queue_rebuild");
  if (rows.some(e => e.stage === "ready")) return plan("确认声明后交接验收版本", "pdd_handoff_episode");
  if (d.batch.ready) return plan("等待后台上传，勿重复交接", null, true);
  if (rows.some(e => e.stage === "approved")) return plan("核对全剧回执和目标集序", "pdd_review_bindings", true);
  return plan("检查平台明细", "pdd_get_drama");
}

export function repairDiagnosis(rows: Drama[], args: Record<string, unknown>) {
  const matches = rows.filter(d => (!args.accountKey || args.accountKey === d.accountKey) &&
    (!args.topic || args.topic === d.topic) && (!args.uid || args.uid === d.uid) &&
    (args.includeCompleted || args.topic || d.coverRepair?.stage === "title_rejected" || coverAction(d) || !d.episodes.every(e => ["replaced", "rebuilt"].includes(e.stage))));
  const offset = Number(args.offset ?? 0), limit = Number(args.limit ?? 30);
  return { total: matches.length, nextOffset: offset + limit < matches.length ? offset + limit : null,
    rows: matches.slice(offset, offset + limit).map(d => ({
      ...diagnoseRepair(d),
      episodes: d.episodes.map(({ position, feedId, stage, sha, declaration, newId, note, versionConflict, allowRebuild }) =>
        ({ position, feedId, stage, sha, declaration, newId, note, versionConflict, allowRebuild })),
    })) };
}
