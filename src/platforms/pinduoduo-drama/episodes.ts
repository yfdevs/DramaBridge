import type { CollectionLoginState } from "../shared/collection-accounts";
export type RepairAccount = {
  accountKey: string;
  name: string;
  phone: string;
  creatorName: string;
  state: CollectionLoginState;
  active: boolean;
};
export type RepairEpisode = {
  position: number;
  feedId: string;
  reason?: string;
  editPlan?: string;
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
  if (drama.episodes.some((ep) => ep.stage === "upload_failed")) return "重建暂停";
  if (job.awaitingBinding) return "等待绑定同步";
  return phases[job.phase] ?? "整剧重建";
}

export type RepairWorkCheck = RepairRoute & {
  rebuildBlocked?: string;
  count: number;
  episodes: RepairEpisode[];
  issues: RepairEpisode[];
  unresolved: { feedId: string; desc: string; reason: string }[];
  previouslyApproved: { feedId: string; desc: string; reason: string }[];
  mismatches: { feedId: string; position: number; recordedPosition: number }[];
  duplicates: number[];
};

type Protocol = {
  version: string;
  ids: number[];
  items: { protocolId: number; protocolName: string; contentUrl: string }[];
};
export type RepairReview = { stage: string; protocol?: Protocol; note?: string };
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
        declaration,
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
