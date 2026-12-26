import { randomUUID } from "node:crypto";
import { withTaskFailureDiagnostics, formatAutomationErrorReport } from "@dramabridge/automation-logging";
import type { FeishuRunnerState, RecreationTask } from "../../../src/platforms/feishu/task-types";
import type { FeishuTaskTransfer } from "../../integrations/feishu/task-runner";
import { claimIdentity, reportWithClaimRefresh, type RpaBackend, type RpaClaim, type RpaIdentity, type RpaTask } from "./rpa-backend";

export type TransferCheckpoint = { baseUrl: string; identity: RpaIdentity; report?: Record<string, unknown>; versionNames?: string[] };
export type TransferJournal = { load(): TransferCheckpoint | undefined; save(value?: TransferCheckpoint): void };
const prefix = "/dramaAiRpa/transfer";
type VersionCover = { name: string; coverUrl: string };
export type RecoverVersionCovers = (task: { originalTitle: string; shareText: string; episodeCount: number; versions: string[] }) => Promise<VersionCover[]>;

function bundleVersionResults(names: string[], result: { shareUrl: string; extractionCode: string; processedEpisodeCount: number }, covers: VersionCover[] = []) {
  // All versions intentionally share the verified bundle containing every title's cover.
  return names.map((name, versionNo) => {
    const matches = covers.filter(cover => cover.name === name);
    if (matches.length !== 1 || !/^https?:\/\//.test(matches[0].coverUrl)) throw new Error(`缺少对应封面链接：${versionNo}（${name}）`);
    return { versionNo, name, coverUrl: matches[0].coverUrl, ...result };
  });
}

export class TransferRunner {
  private state: FeishuRunnerState = { running: false, stopping: false, phase: "idle", message: "点击开始，自动检查待处理任务", completed: 0, failed: 0 };
  private cycle?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private transferRetryAt = 0;
  constructor(private options: { backend: RpaBackend; platform: string; pollSeconds: number; transfer: FeishuTaskTransfer; recoverVersionCovers?: RecoverVersionCovers; journal: TransferJournal; changed(): void }) {}
  status() { return structuredClone(this.state); }
  private update(fields: Partial<FeishuRunnerState>) { Object.assign(this.state, fields); this.options.changed(); }
  start() { if (this.state.running || this.cycle) return; this.update({ running: true, stopping: false }); this.tick(); }
  async stop() {
    clearTimeout(this.timer); this.update({ running: false, stopping: !!this.cycle, nextReadAt: undefined });
    await this.cycle; this.update({ stopping: false });
  }
  private tick() {
    this.cycle = this.scan().catch(error => this.update({ phase: "error", error: error instanceof Error ? error.message : String(error), message: "任务加载或结果保存失败，稍后自动重试" })).finally(() => {
      this.cycle = undefined;
      if (this.state.running) {
        const next = Math.max(Date.now() + this.options.pollSeconds * 1000, this.transferRetryAt);
        this.update({ nextReadAt: new Date(next).toISOString() });
        this.timer = setTimeout(() => this.tick(), Math.max(0, next - Date.now()));
      }
    });
  }
  async flush() {
    const saved = this.options.journal.load();
    if (!saved) return;
    if (saved.baseUrl !== this.options.backend.config.baseUrl) throw new Error("还有结果尚未保存，请恢复原来的服务地址后重试");
    // Only recover this client's recorded claim. Never reset another worker's RUNNING task.
    const report = saved.report ?? { rpaStatus: "FAILED", failStage: "INTERRUPTED", errorMessage: "上次任务意外中断，请核对后重新处理", resultJson: {} };
    if (this.options.platform === "kuaishou-drama" && report.rpaStatus === "SUCCESS") {
      const result = report.resultJson as { shareUrl?: string; extractionCode?: string; processedEpisodeCount?: number; versionResults?: Array<{ name: string; coverUrl?: string; shareUrl?: string }> } | undefined;
      if (result?.shareUrl && (!result.versionResults?.length || result.versionResults.some(version => !version.coverUrl || !version.shareUrl))) {
        // Recover old callbacks only after checking authoritative execution identity.
        const row = (await this.options.backend.all<RpaTask>(`${prefix}/task/page`, { platform: this.options.platform }))
          .find(row => row.id === saved.identity.accountTaskId);
        if (!row || row.workerId !== saved.identity.workerId || row.attemptCount !== saved.identity.attemptCount) {
          this.options.journal.save(undefined);
          return;
        }
        if (row.rpaStatus === "RUNNING") {
          if (!this.options.recoverVersionCovers) throw new Error("旧快手结果缺少封面地址，请启用封面补报处理");
          const names = [row.originalTitle, ...(row.payloadJson.versions ?? [])];
          const covers = await this.options.recoverVersionCovers({ originalTitle: row.originalTitle, versions: row.payloadJson.versions ?? [],
            episodeCount: row.payloadJson.episodeCount, shareText: row.payloadJson.baiduPanResourceLink });
          result.versionResults = bundleVersionResults(names, {
            shareUrl: result.shareUrl,
            extractionCode: result.extractionCode ?? new URL(result.shareUrl).searchParams.get("pwd") ?? "",
            processedEpisodeCount: result.processedEpisodeCount ?? Math.ceil(row.payloadJson.episodeCount * 0.6),
          }, covers);
          this.options.journal.save({ ...saved, report, versionNames: names });
        }
      }
    }
    const result = await reportWithClaimRefresh(this.options.backend, `${prefix}/rpa/report`,
      { ...saved.identity, ...report }, saved.identity, `${prefix}/task/page`, { platform: this.options.platform });
    this.options.journal.save(undefined);
    if (result === "obsolete") {
      this.update({ current: undefined, error: undefined, phase: "reading", message: "任务状态已更新，正在检查待处理任务" });
      return;
    }
    if (saved.report?.rpaStatus === "SUCCESS") {
      if (this.state.current) this.state.current.message = "转存已完成";
      this.update({ completed: this.state.completed + 1 });
    }
  }
  private async scan() {
    this.update({ phase: "reading", error: undefined, nextReadAt: undefined, message: "正在检查待处理任务" });
    await this.flush();
    const tasks = await this.options.backend.all<RpaTask>(`${prefix}/task/page`, { platform: this.options.platform, rpaStatus: "READY" });
    this.update({ lastReadAt: new Date().toISOString() });
    for (const row of tasks) {
      if (!this.state.running) break;
      const claim = await this.options.backend.request<RpaClaim>(`${prefix}/rpa/claim`, { accountTaskId: row.id, workerId: randomUUID() });
      const identity = claimIdentity(claim);
      this.options.journal.save({ baseUrl: this.options.backend.config.baseUrl, identity });
      let task: RecreationTask | undefined;
      let report: Record<string, unknown>;
      let progressQueue = Promise.resolve();
      let lastProgress = 0;
      try {
        if (claim.platform !== this.options.platform || identity.accountTaskId !== row.id) throw new Error("领取的平台或任务不匹配");
        const payload = claim.payloadJson;
        if (!claim.originalTitle || !Number.isInteger(payload.episodeCount) || payload.episodeCount <= 0 || !payload.baiduPanResourceLink) throw new Error("任务素材或集数不完整");
        if (this.options.platform === "kuaishou-drama" && claim.executionVersions) {
          const names = [claim.originalTitle, ...(payload.versions ?? [])];
          if (claim.executionVersions.length !== names.length || claim.executionVersions.some((version, index) => version.versionNo !== index || version.name !== names[index]))
            throw new Error("快手版本执行清单与任务名称不一致，已停止处理");
        }
        const now = new Date().toISOString();
        const count = Math.ceil(payload.episodeCount * (this.options.platform === "tiktok-drama" ? 1 : 0.6));
        task = { id: String(row.id), originalTitle: claim.originalTitle, episodeCount: payload.episodeCount, shareText: payload.baiduPanResourceLink,
          versions: this.options.platform === "kuaishou-drama" ? payload.versions ?? [] : [], downloadCount: count,
          state: "uploading", results: [{ title: claim.originalTitle }], createdAt: now, updatedAt: now };
        this.update({ phase: "processing", current: task, message: `正在处理：${task.originalTitle}` });
        const result = await this.options.transfer({ title: task.originalTitle, versionTitle: task.originalTitle, versions: task.versions,
          episodeCount: task.episodeCount, shareText: task.shareText, onProgress: progress => {
            task!.progress = { ...progress, total: progress.total ?? count };
            this.update({ current: task });
            if (Date.now() - lastProgress < 2000) return;
            lastProgress = Date.now();
            progressQueue = progressQueue.then(async () => { await this.options.backend.request(`${prefix}/rpa/report`, { ...identity, rpaStatus: "RUNNING", resultJson: { ...progress, total: progress.total ?? count } }); }).catch(() => undefined);
          } });
        const extractionCode = new URL(result.shareUrl).searchParams.get("pwd") || "";
        task.results = [{ title: task.originalTitle, shareUrl: result.shareUrl, remotePath: result.path, extractionCode }];
        task.state = "completed"; task.message = "转存完成，正在保存结果"; task.progress = undefined;
        const bundleResult = { shareUrl: result.shareUrl, extractionCode, processedEpisodeCount: count };
        const versionNames = [task.originalTitle, ...task.versions];
        if (this.options.platform === "kuaishou-drama") {
          task.results = versionNames.map(title => ({ title, shareLayout: "bundle", shareUrl: result.shareUrl, remotePath: result.path, extractionCode }));
        }
        report = { rpaStatus: "SUCCESS", resultJson: { ...bundleResult,
          ...(this.options.platform === "kuaishou-drama" ? { versionResults: bundleVersionResults(versionNames, bundleResult, result.versionCovers) } : {}),
        } };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const unavailable = this.options.platform === "wechat-drama" &&
          (detail.includes("[BAIDU_TRANSFER_UNAVAILABLE]") || /HTTP 404[：:]\s*\/share\/transfer\b/.test(detail));
        if (unavailable) this.transferRetryAt = Date.now() + 15 * 60_000;
        const target = detail.match(/(?:目标=|回查仍缺少：)([^\r\n]+)/)?.[1];
        const message = unavailable
          ? "百度网盘转存接口 /share/transfer 返回 HTTP 404，回查未确认文件已保存。请稍后检查百度网盘客户端的转存功能并重试。"
            + (target ? "目标文件：" + target.split("/").pop() : "")
          : formatAutomationErrorReport(error, { maxLength: 10_000 });
        if (task) { task.state = "failed"; task.message = message; }
        const failStage = task?.progress?.stage || "TRANSFER";
        report = { rpaStatus: "FAILED", failStage, errorMessage: withTaskFailureDiagnostics(message, error, failStage), resultJson: {} };
        this.update({ failed: this.state.failed + 1 });
      }
      await progressQueue; // A late RUNNING report must never follow the terminal report.
      this.options.journal.save({ baseUrl: this.options.backend.config.baseUrl, identity, report,
        ...(task && this.options.platform === "kuaishou-drama" ? { versionNames: [task.originalTitle, ...task.versions] } : {}),
      });
      this.update({ phase: "writing", current: task, message: "正在保存结果" });
      await this.flush(); // Outside execution catch: a failed callback must never rerun the transfer.
      if (Date.now() < this.transferRetryAt) {
        this.update({ phase: "waiting", message: "百度网盘转存异常，已暂停领取新任务，15 分钟后自动检查", error: task?.message });
        return;
      }
    }
    this.update({ phase: "waiting", message: "本轮处理完成，等待新任务" });
  }
}
