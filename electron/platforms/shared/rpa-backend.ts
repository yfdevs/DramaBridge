export type BackendConfig = { baseUrl: string; username: string; password: string };
export type RpaPage<T> = { total: number; data: T[] };
export type RpaPayload = { episodeCount: number; baiduPanResourceLink: string; versions?: string[]; versionSchemaVersion?: number };
export type PublishResult = { stage?: string; topicId?: string; manifest?: unknown; totalBatchCount?: number; uploadedBatchCount?: number; pendingPublishBatch?: number | null; manifestUpgrade?: unknown };
export type RpaTask = {
  id: number; originalTitle: string; episodeCount: number; rpaStatus: string;
  platformApplyId?: string; pinduoduoAccountId?: string;
  payloadJson: RpaPayload; resultJson?: PublishResult; errorMessage?: string;
  workerId?: string; attemptCount?: number; claimTime?: string; reportTime?: string;
};
export type RpaIdentity = { accountTaskId: number; workerId: string; attemptCount: number };
export type RpaClaim = RpaIdentity & { originalTitle: string; payloadJson: RpaPayload; resultJson?: PublishResult; platformApplyId?: string; pinduoduoAccountId?: string; platform?: string; executionVersions?: Array<{ versionNo: number; name: string }> };

export class RpaBackendError extends Error {
  constructor(message: string, readonly status: number, readonly code?: number) {
    super(message);
    this.name = "RpaBackendError";
  }
  get claimExpired() { return /领取身份.*失效|请勿回报旧轮次结果/.test(this.message); }
}

/** Uses the backend's existing Sa-Token login protocol. Never replay ambiguous writes. */
export class RpaBackend {
  private token?: { tokenName: string; tokenValue: string };
  private loginPromise?: Promise<void>;
  constructor(readonly config: BackendConfig, private fetcher: typeof fetch = fetch) {
    if (!/^https?:$/.test(new URL(config.baseUrl).protocol)) throw new Error("请填写以 http:// 或 https:// 开头的服务地址");
  }
  private async authenticate() {
    if (this.token) return;
    this.loginPromise ??= (async () => {
      if (!this.config.username || !this.config.password) throw new Error("请在全局配置的“任务服务”中填写登录账号和密码");
      const response = await this.fetcher(this.config.baseUrl.replace(/\/+$/, "") + "/user/login", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: this.config.username, password: this.config.password }), signal: AbortSignal.timeout(30_000),
      });
      const body = await response.json();
      if (!response.ok || body.code !== 0 || !body.data?.tokenValue) throw new Error(body.msg || "登录失败，请检查账号和密码");
      this.token = { tokenName: body.data.tokenName || "satoken", tokenValue: body.data.tokenValue };
    })();
    const pending = this.loginPromise;
    try { await pending; } finally { if (this.loginPromise === pending) this.loginPromise = undefined; }
  }
  async request<T>(pathname: string, body?: unknown, method = "POST", binary = false): Promise<T> {
    // Retry only explicit authentication rejection, once. Transport failures and
    // business errors may hide an accepted write and must never be replayed here.
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.authenticate();
      const token = this.token!;
      const form = body instanceof FormData;
      const response = await this.fetcher(this.config.baseUrl.replace(/\/+$/, "") + pathname, {
        method, headers: { [token.tokenName]: token.tokenValue, ...(body !== undefined && !form ? { "content-type": "application/json" } : {}) },
        body: body === undefined ? undefined : form ? body : JSON.stringify(body), signal: AbortSignal.timeout(120_000),
      });
      if (response.status === 401) {
        if (this.token === token) this.token = undefined;
        if (attempt === 0) continue;
        throw new RpaBackendError("登录状态恢复失败，稍后自动重试", 401, 401);
      }
      const contentType = response.headers.get("content-type") || "";
      if (binary && response.ok && !contentType.includes("json")) return new Uint8Array(await response.arrayBuffer()) as T;
      const result = await response.json();
      if (result.code === 401) {
        // A late rejection for the old token must not invalidate a newer login.
        if (this.token === token) this.token = undefined;
        if (attempt === 0) continue;
      }
      if (!response.ok || result.code !== 0) throw new RpaBackendError(result.msg || "任务服务暂时无法访问，请稍后重试", response.status, result.code);
      return result.data as T;
    }
    throw new Error("登录状态恢复失败，稍后自动重试");
  }
  async all<T>(pathname: string, filter: object = {}): Promise<T[]> {
    const rows: T[] = [];
    for (let page = 1; ; page++) {
      const result = await this.request<RpaPage<T>>(pathname, { ...filter, page, pageSize: 100 });
      if (!Array.isArray(result.data) || !Number.isFinite(result.total)) throw new Error("任务列表加载失败，请稍后重试");
      rows.push(...result.data);
      if (rows.length >= result.total) return rows;
      if (!result.data.length) throw new Error("任务列表未加载完整，请稍后重试");
    }
  }
}

/** Refresh a rejected execution before deciding whether its callback is still valid. */
export async function reportWithClaimRefresh(
  api: RpaBackend,
  path: string,
  body: Record<string, unknown>,
  identity: RpaIdentity,
  pagePath: string,
  filter: object,
): Promise<"reported" | "obsolete"> {
  try {
    await api.request(path, body);
    return "reported";
  } catch (error) {
    if (!(error instanceof RpaBackendError) || !error.claimExpired) throw error;
  }
  const current = (await api.all<RpaTask>(pagePath, filter)).find(task => task.id === identity.accountTaskId);
  if (!current) return "obsolete";
  const sameRound = current.workerId === identity.workerId && current.attemptCount === identity.attemptCount;
  if (sameRound && ["SUCCESS", "FAILED", "REJECTED", "CONFIRM_REQUIRED"].includes(current.rpaStatus)
    && current.rpaStatus === body.rpaStatus) return "reported";
  if (current.rpaStatus === "RUNNING" && (!current.workerId || !Number.isInteger(current.attemptCount))) {
    throw new Error("任务状态正在同步，稍后自动重试");
  }
  if (!sameRound || current.rpaStatus !== "RUNNING") return "obsolete";
  await api.request(path, body); // One retry after authoritative identity readback.
  return "reported";
}

export function claimIdentity(claim: RpaClaim): RpaIdentity {
  if (!Number.isSafeInteger(claim.accountTaskId) || claim.accountTaskId <= 0 || !claim.workerId || !Number.isInteger(claim.attemptCount) || claim.attemptCount < 1) throw new Error("任务信息不完整，已停止处理，请刷新任务后重试");
  return { accountTaskId: claim.accountTaskId, workerId: claim.workerId, attemptCount: claim.attemptCount };
}
