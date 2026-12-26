import { randomUUID } from "node:crypto";

import type { ReportAttempt } from "./collection-archive";
import type { CollectionTrace } from "./collection-trace";

type Archive = (report: ReportAttempt) => Promise<void>;
type Session = { tokenName: string; tokenValue: string };
type ReportPath = `/${string}/collection/${"dramas" | "playbacks"}`;

export class CollectionBackend {
  private static current?: CollectionBackend;

  // Cron starts multiple platforms together. A second admin login can invalidate the first session.
  static shared(baseUrl: string, username: string, password: string, archive?: Archive) {
    const client = this.current;
    if (client && client.baseUrl === baseUrl && client.username === username && client.password === password && client.archive === archive) {
      return client;
    }
    return this.current = new CollectionBackend(baseUrl, username, password, fetch, archive);
  }

  private readonly base: string;
  private session?: Promise<Session>;

  constructor(private baseUrl: string, private username: string, private password: string, private send = fetch, private archive?: Archive) {
    const url = new URL(baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("请检查全局配置中的采集服务地址");
    }
    this.base = baseUrl.replace(/\/+$/, "") + "/api/b";
  }

  private async post(path: string, json: string, headers: Record<string, string> = {}) {
    const response = await this.send(this.base + path, {
      method: "POST", redirect: "error", headers: { "Content-Type": "application/json", ...headers },
      body: json, signal: AbortSignal.timeout(path === "/auth/login" ? 30_000 : 120_000),
    });
    const body = await response.json().catch(() => null);
    return { response, body };
  }

  private async authenticate(): Promise<Session> {
    if (!this.username || !this.password) throw new Error("请在全局配置的“采集服务”中填写管理端账号和密码");
    const { response, body } = await this.post("/auth/login", JSON.stringify({ username: this.username, password: this.password }));
    const data = body?.data;
    if (!response.ok || !data?.tokenValue || !data.tokenName) {
      throw new Error(body?.msg || body?.message || "采集服务登录失败，请检查地址和账号");
    }
    return { tokenName: data.tokenName, tokenValue: data.tokenValue };
  }

  login() {
    this.session ??= this.authenticate().catch(error => {
      this.session = undefined;
      throw error;
    });
    return this.session;
  }

  // The authenticated backend is shared, but events must stay with this account's run.
  forRun(trace: CollectionTrace) {
    return {
      request: async (path: ReportPath, payload: object, name?: string) => {
        const list = path.endsWith("/dramas");
        const label = name ?? (list ? "剧目" : "播放量");
        const rows = list ? ("dramas" in payload && payload.dramas) : ("playbacks" in payload && payload.playbacks);
        const counts = Array.isArray(rows) ? { [list ? "dramaCount" : "playbackCount"]: rows.length } : {};
        trace.progress("上报" + label);
        trace.note("准备上报" + label, counts);
        await this.request(path, payload, trace);
        trace.note(label + "上报已确认", counts);
      },
    };
  }

  async request(path: ReportPath, payload: object, trace?: Pick<CollectionTrace, "warn">) {
    const key = randomUUID();
    const json = JSON.stringify(payload);
    for (let attempt = 0; ; attempt++) {
      const session = this.login();
      const token = await session;
      await this.archive?.({
        url: this.base + path, body: json, header: token.tokenName, key, attempt: attempt + 1,
        accountId: "accountId" in payload ? String(payload.accountId) : "unknown",
      });
      const sentAt = Date.now();
      const { response, body } = await this.post(path, json, {
        [token.tokenName]: token.tokenValue, "Idempotency-Key": key,
      }).catch(error => {
        trace?.warn("上报未收到响应，结果待核实", { attempt: attempt + 1, requestMs: Date.now() - sentAt });
        throw error;
      });
      const receipt = {
        attempt: attempt + 1, requestMs: Date.now() - sentAt, httpStatus: response.status,
        businessCode: Number.isSafeInteger(body?.code) ? body.code : undefined,
      };
      // Only an explicit authentication rejection permits replay of a write.
      if (response.status === 401 || body?.code === 401) {
        trace?.warn(attempt ? "上报重新登录后仍被拒绝" : "上报登录失效，准备重新登录", receipt);
        if (this.session === session) this.session = undefined;
        if (!attempt) continue;
        throw new Error("采集服务登录状态已失效，请检查管理端账号");
      }
      if (!response.ok || body?.code !== 0 || body.data !== true) {
        trace?.warn("上报未获成功确认", receipt);
        const reason = body?.msg || body?.message;
        if (path.endsWith("/dramas") && typeof reason === "string" && /缺少\s*failure_reason\s*列/i.test(reason)) {
          throw new Error("采集服务数据库缺少 failure_reason 列，请后台管理员执行剧目采集表增量迁移后重新采集，无需重新登录平台");
        }
        throw new Error(body?.msg || body?.message || `采集服务未确认导入成功（HTTP ${response.status}）`);
      }
      return;
    }
  }
}
