import type { CollectionLoginState } from "../shared/collection-accounts";
export type RepairAccount = {
  accountKey: string;
  name: string;
  phone: string;
  creatorName: string;
  state: CollectionLoginState;
  active: boolean;
  loginExpired?: boolean;
};
export type RepairWorkerState = { running: boolean; busy: boolean; retrying: boolean; blockedAccounts: number; accountKey?: string };
export type RepairBrowserState = { supported: boolean; running: boolean; visible: boolean; headless: boolean };
export type RepairCleanupPreview = { preview: true; title: string; revision: string; bytes: number; count: number; files: { path: string; bytes: number }[]; omitted: number; retained: string };
export type RepairEpisode = {
  position: number;
  feedId: string;
  reason?: string;
  editPlan?: string;
  editPlanSha?: string;
  versionConflict?: string;
  allowRebuild?: boolean;
  editEvidence?: string;
  newTopic?: string;
  issue?: boolean;
  unbound?: boolean;
  batchId?: string;
  desc?: string;
  stage?: string;
  newId?: string;
  sha?: string;
  declaration?: number;
  note?: string;
};
type RepairRoute = { auditStatus?: number; mode?: "rebuild" | "supplement" | "unknown" };
export type RepairDrama = RepairRoute & {
  coverIssue?: string;
  coverCheckedAt?: number;
  coverNote?: string;
  coverRepair?: { stage: "generated" | "saving" | "saved" | "title_rejected"; rejection?: string; verification?: "pending-review" | "waiting" | "conflict"; topic: string; file: string; sha: string };
  recoveryState?: "waiting" | "resumed" | "editing" | "confirmed";
  recoveryNote?: string;
  recoveryIssues?: { feedId: string; position: number; topic: string; reason: string }[];
  dramaAuditStatus?: number;
  dramaAuditTopic?: string;
  dramaAuditCheckedAt?: number;
  dramaAuditNote?: string;
  dramaAuditReason?: string;
  numberCheckAt?: number;
  numberCheckNote?: string;
  activeAction?: string;
  cleanedAt?: number;
  cleanedBytes?: number;
  revision: string;
  deleteBlocked?: string;
  rebuild?: {
    phase: string;
    count: number;
    published: number;
    newTopic?: string;
    updatedAt: number;
    pendingCount?: number;
    awaitingBinding?: number;
  };
  topic: string;
  accountKey: string;
  uid: string;
  accountName?: string;
  title: string;
  count: number;
  updatedAt?: number;
  createdAt?: number;
  batch?: { total: number; handedOff: number; waiting: number[]; ready: boolean; hold?: string };
  episodes: RepairEpisode[];
};

const audits: Record<number, string> = { 0: "待完结", 1: "审核通过", 2: "审核失败", 3: "审核中" };
const phases: Record<string, string> = {
  downloading: "下载网盘全集",
  checking: "合并并校验全集",
  prepared: "核对原剧",
  deleting: "确认原剧删除结果",
  deleted: "已删除原剧",
  uploading: "上传全集",
  creating: "确认新剧创建结果",
  created: "新剧已创建",
  binding: "关联新剧",
  publishing: "确认发布回执",
  verifying: "核对已绑定集数",
  done: "重建完成",
};

export function auditLabel(status?: number) {
  return status === undefined ? "待核对" : (audits[status] ?? "待核对");
}

export function rebuildLabel(drama: RepairDrama) {
  const job = drama.rebuild;
  if (!job) return "";
  if (job.phase === "done") return "重建完成";
  if (drama.recoveryState === "editing") return "待剪辑复看";
  if (job.awaitingBinding) return "核对视频绑定";
  if (job.phase === "creating") return "建剧结果待核对";
  if (drama.recoveryState === "waiting") return "自动核对中";
  if (drama.episodes.some((ep) => ep.stage === "upload_failed")) {
    if (job.phase === "deleting") return "删除结果待核对";
    if (job.phase === "publishing" && !job.awaitingBinding) return "发布结果待核对";
    return "重建失败";
  }
  return phases[job.phase] ?? "整剧重建";
}

export type RepairWorkCheck = RepairRoute & {
  binding?: { note: string; missing?: number[]; count?: number; matched?: number };
  auditAlerts?: string[];
  coverIssue?: string;
  dramaAuditReason?: string;
  rebuildBlocked?: string;
  count: number;
  episodes: RepairEpisode[];
  issues: RepairEpisode[];
  unresolved: { feedId: string; desc: string; reason: string }[];
  previouslyApproved: { feedId: string; desc: string; reason: string }[];
  mismatches: { feedId: string; position: number; recordedPosition: number }[];
  duplicates: number[];
};

export function repairFailure(drama: RepairDrama) {
  return [...new Set([
    drama.coverRepair?.stage !== "saved" ? drama.coverNote || drama.coverIssue : undefined,
    ["waiting", "editing"].includes(drama.recoveryState ?? "") ? drama.recoveryNote : undefined,
    ...drama.episodes.filter(ep => ["upload_failed", "rejected", "sending", "replacing"].includes(ep.stage ?? "") ||
      (ep.stage === "approved" && ep.unbound)).map(ep => ep.note),
    drama.batch?.hold,
    drama.batch?.hold ? drama.numberCheckNote : undefined,
    drama.dramaAuditNote,
  ].filter((note): note is string => !!note?.trim()))].join("；");
}

export function repairIssue(drama: RepairDrama) {
  return [...new Set([repairFailure(drama), drama.dramaAuditReason].filter(Boolean))].join("；");
}

export function episodeRanges(positions: number[]) {
  const numbers = [...new Set(positions.filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  const ranges: string[] = [];
  for (let i = 0; i < numbers.length; i++) {
    const start = numbers[i]!;
    let end = start;
    while (numbers[i + 1] === end + 1) end = numbers[++i]!;
    ranges.push(start === end ? String(start) : `${start}–${end}`);
  }
  return ranges;
}

type Protocol = {
  version: string;
  ids: number[];
  items: { protocolId: number; protocolName: string; contentUrl: string }[];
};
export type RepairReview = { stage: string; protocol?: Protocol; note?: string };
export type RepairBindingMember = { feedId: string; position: number; newId: string };
export type RepairBindingReview = {
  results: (RepairBindingMember & { stage: string; note?: string })[];
  protocol?: Protocol;
  order?: string[];
};
export const target = (drama: RepairDrama) => ({
  accountKey: drama.accountKey,
  uid: drama.uid,
  topic: drama.topic,
});
async function invoke<T>(action: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!window.ipcRenderer) throw Error("请在桌面应用内使用改剧功能");
  return window.ipcRenderer.invoke("pinduoduo-drama:episodes:run", {
    action,
    ...params,
  }) as Promise<T>;
}
export const episodesService = {
  browserVisibility: (accountKey: string, visible?: boolean) => invoke<RepairBrowserState>("browser_visibility", { accountKey, ...(visible === undefined ? {} : { visible }) }),
  cleanupPreview: (drama: RepairDrama) => invoke<RepairCleanupPreview>("cleanup_completed", target(drama)),
  cleanup: (drama: RepairDrama, revision: string) => invoke<{ cleaned: boolean; bytes: number; count: number; errors: string[] }>("cleanup_completed", { ...target(drama), revision, confirmed: true }),
  identifyBlanks: (drama: RepairDrama) => invoke<{ matched: number; total: number; results: { feedId: string; position?: number; state: string; reason?: string }[] }>("discover_numbers", target(drama)),
  repairCover: (drama: RepairDrama) => invoke("repair_cover", target(drama)),
  workerStatus: () => invoke<RepairWorkerState>("worker_status"),
  startWorker: () => invoke<RepairWorkerState>("worker_start"),
  stopWorker: () => invoke<RepairWorkerState>("worker_stop"),
  accounts: (statusOnly = false) => invoke<RepairAccount[]>("repair-accounts", { statusOnly }),
  login: (accountKey: string) => invoke("login", { accountKey }),
  checkLogin: (accountKey: string) =>
    invoke<{ verified: boolean; uid: string; creatorName: string }>("check_login", { accountKey }),
  history: () => invoke<{ rows: RepairDrama[] }>("history"),
  deleteTask: (drama: RepairDrama) =>
    invoke<{ deleted: true; episodes: number }>("delete_task", {
      ...target(drama),
      revision: drama.revision,
      confirmed: true,
    }),

  open: (drama?: RepairDrama) => invoke<void>("open", drama ? target(drama) : {}),

  checkWorks: (drama: RepairDrama) => invoke<RepairWorkCheck>("get", target(drama)),
  recover: (drama: RepairDrama) => invoke<{ note: string }>("recover_task", target(drama)),
  reviewBindings: (drama: RepairDrama, members: RepairBindingMember[]) =>
    invoke<RepairBindingReview>("review_bindings", { ...target(drama), members }),
  replaceBatch: (
    drama: RepairDrama,
    members: RepairBindingMember[],
    protocol: Protocol,
    order: string[],
  ) =>
    invoke("replace_batch", {
      ...target(drama),
      members,
      order,
      version: protocol.version,
      ids: protocol.ids,
      agreed: true,
    }),
  addIssues: (drama: RepairDrama) => invoke<{ added: number[] }>("create", target(drama)),
  download: (drama: RepairDrama, positions: number[]) =>
    invoke("download", { ...target(drama), positions }),
  queueRebuild: (drama: RepairDrama) =>
    invoke("queue_rebuild", {
      ...target(drama),
      confirmed: true,
      batch: drama.episodes.map(({ feedId, position, sha, declaration }) => ({
        feedId,
        position,
        sha,
        declaration: declaration ?? 1,
      })),
    }),
  editPlan: (
    action: "record_plan" | "choose",
    drama: RepairDrama,
    ep: RepairEpisode,
    editPlan: string,
  ) =>
    invoke<RepairReview | null>(action, {
      ...target(drama),
      position: ep.position,
      feedId: ep.feedId,
      sha: ep.sha,
      editPlan,
    }),
  episode: (
    action: "retry" | "upload" | "review" | "replace",
    drama: RepairDrama,
    ep: RepairEpisode,
    protocol?: Protocol,
    allowRebuild = false,
  ) =>
    invoke<RepairReview | null>(action, {
      ...target(drama),
      position: ep.position,
      feedId: ep.feedId,
      newId: ep.newId,
      sha: ep.sha,
      declaration: ep.declaration ?? 1,
      ...(["upload", "retry"].includes(action) ? { allowRebuild } : {}),
      ...(protocol ? { version: protocol.version, ids: protocol.ids, agreed: true } : {}),
    }),
};
