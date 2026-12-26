import { randomUUID } from "node:crypto";
import { formatAutomationErrorReport } from "@dramabridge/automation-logging";
import ExcelJS from "exceljs";
import type { PinduoduoUploadStore, PinduoduoUploadRecord } from "@dramabridge/pinduoduo-drama-automation";
import type { ShortplayApplyRecord } from "../../../packages/pinduoduo-drama-automation/src/app/shortplay-manage-page";
import { checkPinduoduoUploadCheckpoint } from "../../../packages/pinduoduo-drama-automation/src/storage/upload-checkpoint";
import { claimIdentity, type RpaBackend, type RpaClaim, type RpaTask, type PublishResult } from "../shared/rpa-backend";

export type PinduoduoBackendAccount = { id: string; name: string; creatorName: string; phone: string; enabled: boolean };
export type PublishCheckpoint = { claim: RpaClaim; result: PublishResult; pending?: { path: string; body: object }; terminal?: boolean };
export type PublishJournal = { load(): Record<string, PublishCheckpoint>; save(value: Record<string, PublishCheckpoint>): void };
const prefix = "/pinduoduoDramaRpa";
function clientResult(result: PublishResult = {}): PublishResult {
  const output: PublishResult = {};
  for (const key of ["stage", "topicId", "manifest", "totalBatchCount", "uploadedBatchCount", "pendingPublishBatch", "manifestUpgrade"] as const) {
    if (Object.prototype.hasOwnProperty.call(result, key)) Object.assign(output, { [key]: result[key] });
  }
  return output; // Human publishConfirmations belong exclusively to the backend.
}

/** Backend owns task locks and checkpoints; the journal only retains unacknowledged callbacks. */
export class PinduoduoBackend {
  constructor(private api: RpaBackend, private journal: PublishJournal,
    private source?: { read?(): Promise<unknown>; resolve(title: string): Promise<{ shareText: string }> }) {}

  private async completeResources(account: PinduoduoBackendAccount, ids?: Set<number>) {
    if (!this.source || ids?.size === 0) return;
    const tasks = (await this.tasks({ pinduoduoAccountId: account.id }))
      .filter(task => (!ids || ids.has(task.id)) && ["PENDING", "READY"].includes(task.rpaStatus)
        && !task.payloadJson?.baiduPanResourceLink?.trim());
    if (!tasks.length) return;
    // Load the entire index once. A document permission/network error must not
    // turn into one failed remote read for every drama in the list.
    await this.source.read?.();
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("拼多多全集素材");
    sheet.addRow(["剧名", "集数", "发布账号", "百度网盘链接", "平台申报ID"]);
    const errors: string[] = [];
    for (const task of tasks) {
      try {
        const { shareText } = await this.source.resolve(task.originalTitle);
        if (shareText === task.payloadJson?.baiduPanResourceLink) continue;
        sheet.addRow([task.originalTitle, task.episodeCount ?? task.payloadJson?.episodeCount, account.name, shareText, task.platformApplyId]);
      } catch (error) {
        // Missing/ambiguous titles stay pending; other dramas may still upload.
        // resolveResource checks again before a READY task can be claimed.
        console.warn("[pinduoduo-source]", error instanceof Error ? error.message : String(error));
      }
    }
    if (sheet.rowCount > 1) {
      const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "pinduoduo-full-resources.xlsx");
      const result = await this.api.request<{ failCount?: number; errors?: Array<{ message?: string }> }>(`${prefix}/accountTask/importExcel`, form);
      errors.push(...(result.errors ?? []).map(item => item.message || "全集素材保存失败"));
      if (result.failCount && !result.errors?.length) errors.push(`${result.failCount} 条全集素材保存失败`);
    }
    if (errors.length) throw new Error(errors.join("；"));
  }
  async accounts() { return this.api.request<PinduoduoBackendAccount[]>(`${prefix}/account/list`, { enabled: true }); }
  async repairResources() {
    for (const account of await this.accounts()) await this.completeResources(account);
  }
  async prepare() {
    // Final callbacks do not require an enabled publishing account or browser login.
    for (const [key, value] of Object.entries(this.journal.load())) {
      if (key.startsWith(this.api.config.baseUrl.replace(/\/+$/, "") + "/") && value.pending && value.terminal) await this.flush(key);
    }
    await this.accounts();
  }
  async available(account: PinduoduoBackendAccount) {
    const current = (await this.accounts()).find(item => item.id === account.id);
    if (!current || current.phone !== account.phone || current.name !== account.name || current.creatorName !== account.creatorName) throw new Error(`账号“${account.name}”已停用或修改，请停止并重新启动`);
    return true;
  }
  private tasks(filter = {}) { return this.api.all<RpaTask>(`${prefix}/accountTask/page`, filter); }
  async uploadIssues(accountId: string) {
    return (await this.tasks({ pinduoduoAccountId: accountId })).filter(t =>
      t.pinduoduoAccountId === accountId && ["FAILED", "CONFIRM_REQUIRED"].includes(t.rpaStatus));
  }
  async resolveUploadIssue(task: RpaTask, published: boolean) {
    const result = task.resultJson;
    if (published && task.rpaStatus === "CONFIRM_REQUIRED" && result?.pendingPublishBatch) {
      await this.api.request(`${prefix}/accountTask/confirmPublish`, {
        accountTaskId: task.id, batchNo: result.pendingPublishBatch, published: true,
        remark: "DramaBridge MCP 已核对平台剧 ID、集序、视频 ID 和发布时间",
      });
    } else if (!published && task.rpaStatus === "FAILED" && !result?.pendingPublishBatch && result?.stage !== "PUBLISH") {
      const response = await this.api.request<{ success: boolean; message?: string }[]>(
        `${prefix}/accountTask/updateStatus`, { ids: [task.id], rpaStatus: "READY", remark: "DramaBridge MCP 单任务恢复" });
      if (response.length !== 1 || !response[0]?.success) throw Error(response[0]?.message || "任务未恢复");
    } else throw Error("上传任务状态不允许此操作");
  }
  private async syncSubmittedApplyIds(account: PinduoduoBackendAccount, records: ShortplayApplyRecord[]) {
    const tasks = await this.tasks({ pinduoduoAccountId: account.id });
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("拼多多申报ID补齐");
    sheet.addRow(["剧名", "集数", "发布账号", "百度网盘链接", "平台申报ID"]);
    const errors: string[] = [];
    const bindings = new Map<number, string>();
    for (const task of tasks) {
      if (task.platformApplyId?.trim() || !["PENDING", "READY"].includes(task.rpaStatus)) continue;
      const title = task.originalTitle.trim();
      const matches = records.filter(record => record.title.trim() === title);
      if (!matches.length) continue;
      // Never guess between same-name applications, even if only one passed
      // review. The imported task must bind to one account-local application.
      if (matches.length !== 1 || tasks.filter(other => other.originalTitle.trim() === title).length !== 1) {
        errors.push(`《${title}》存在同名任务或多条平台申报，未自动绑定`);
        continue;
      }
      const match = matches[0]!;
      const episodes = task.episodeCount ?? task.payloadJson?.episodeCount;
      if (!Number.isSafeInteger(match.id) || match.id! <= 0 || !Number.isSafeInteger(episodes) || episodes! <= 0
        || (match.episodeCount !== undefined && match.episodeCount !== episodes)
        || tasks.some(other => other.platformApplyId === String(match.id))) {
        errors.push(`《${title}》申报ID或集数不匹配，未自动绑定`);
        continue;
      }
      const link = task.payloadJson?.baiduPanResourceLink?.trim();
      if (!link) continue; // The Excel endpoint requires a full resource, never a platform demo URL.
      sheet.addRow([task.originalTitle, episodes, account.name, link, String(match.id)]);
      bindings.set(task.id, String(match.id));
    }
    if (sheet.rowCount > 1) {
      const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "pinduoduo-application-ids.xlsx");
      // Import supports binding an existing same-name task's optional ID.
      // Unlike syncApproved, this endpoint does not assert platform approval.
      const result = await this.api.request<{ failCount?: number; errors?: Array<{ message?: string }> }>(`${prefix}/accountTask/importExcel`, form);
      errors.push(...(result.errors ?? []).map(item => item.message || "平台申报ID回写失败"));
      if (result.failCount && !result.errors?.length) errors.push(`${result.failCount} 条平台申报ID回写失败`);
      const saved = await this.tasks({ pinduoduoAccountId: account.id });
      for (const [id, applyId] of bindings) {
        if (!saved.some(task => task.id === id && task.platformApplyId === applyId)) {
          errors.push(`任务 ${id} 的平台申报ID尚未保存到原任务，请刷新后重试`);
        }
      }
    }
    if (errors.length) throw new Error(errors.join("；"));
  }
  private record(task: RpaTask, accounts: PinduoduoBackendAccount[]): PinduoduoUploadRecord & { accountTaskId: number } {
    const statuses: Record<string, PinduoduoUploadRecord["status"]> = { SUCCESS: "UPLOADED", RUNNING: "UPLOADING" };
    const id = Number(task.platformApplyId);
    return { accountTaskId: task.id, platformApplyId: Number.isSafeInteger(id) && id > 0 ? id : undefined, title: task.originalTitle, episodeCount: task.episodeCount ?? task.payloadJson?.episodeCount,
      accountProfileName: accounts.find(account => account.id === task.pinduoduoAccountId)?.name ?? task.pinduoduoAccountId,
      attempts: task.attemptCount ?? 0, status: statuses[task.rpaStatus] ?? task.rpaStatus as PinduoduoUploadRecord["status"],
      demoUrl: task.payloadJson?.baiduPanResourceLink, resourceSource: "BACKEND", errorMessage: task.errorMessage,
      stage: task.resultJson?.stage as PinduoduoUploadRecord["stage"], totalBatchCount: task.resultJson?.totalBatchCount,
      uploadedBatchCount: task.resultJson?.uploadedBatchCount, createdAt: task.claimTime ?? "", updatedAt: task.reportTime ?? "" };
  }
  async list() { const [tasks, accounts] = await Promise.all([this.tasks(), this.api.request<PinduoduoBackendAccount[]>(`${prefix}/account/list`, {})]); return tasks.map(task => this.record(task, accounts)); }
  async resetFailed(account?: string, id?: number, accountTaskId?: number) {
    const accounts = await this.api.request<PinduoduoBackendAccount[]>(`${prefix}/account/list`, {});
    const tasks = (await this.tasks()).filter(task => task.rpaStatus === "FAILED" && (!account || accounts.some(a => a.id === task.pinduoduoAccountId && a.name === account)) && (accountTaskId !== undefined ? task.id === accountTaskId : id === undefined || task.platformApplyId === String(id)));
    if (!tasks.length) return 0;
    const result = await this.api.request<Array<{ success: boolean; message?: string }>>(`${prefix}/accountTask/updateStatus`, { ids: tasks.map(task => task.id), rpaStatus: "READY", remark: "客户端重新处理" });
    const failed = result.filter(item => !item.success);
    if (failed.length) throw new Error(failed.map(item => item.message || "任务不能重试").join("；"));
    return result.length;
  }
  async confirmPublication(account: string, id: number | undefined, published: boolean, accountTaskId?: number) {
    const accounts = await this.api.request<PinduoduoBackendAccount[]>(`${prefix}/account/list`, {});
    const matches = (await this.tasks()).filter(task => (accountTaskId !== undefined ? task.id === accountTaskId : id !== undefined && task.platformApplyId === String(id)) && accounts.some(a => a.id === task.pinduoduoAccountId && a.name === account));
    const task = matches[0];
    if (matches.length !== 1 || !task || task.rpaStatus !== "CONFIRM_REQUIRED" || !task.resultJson?.pendingPublishBatch) throw new Error("该任务没有唯一的待确认发布批次");
    await this.api.request(`${prefix}/accountTask/confirmPublish`, { accountTaskId: task.id, batchNo: task.resultJson.pendingPublishBatch, published, remark: "已由用户核对平台发布结果" });
  }
  private key(account: string, id: number) { return `${this.api.config.baseUrl.replace(/\/+$/, "")}/${account}/task/${id}`; }
  private save(key: string, value?: PublishCheckpoint) { const all = this.journal.load(); if (value) all[key] = value; else delete all[key]; this.journal.save(all); }
  private async flush(key: string) {
    const entry = this.journal.load()[key];
    if (!entry?.pending) return;
    await this.api.request(entry.pending.path, entry.pending.body);
    if (entry.terminal) this.save(key); else { delete entry.pending; this.save(key, entry); }
  }
  forAccount(account: PinduoduoBackendAccount): PinduoduoUploadStore {
    const own = () => Object.entries(this.journal.load()).filter(([key]) => key.startsWith(`${this.api.config.baseUrl.replace(/\/+$/, "")}/${account.id}/`));
    const lookup = (id: number) => {
      const key = this.key(account.id, id);
      const current = this.journal.load()[key];
      if (current) return current;
      // Preserve callbacks and published-batch checkpoints from the old application-ID keys.
      const legacy = own().find(([, value]) => value.claim.accountTaskId === id);
      if (!legacy) return undefined;
      const migrated = this.journal.load();
      migrated[key] = legacy[1];
      delete migrated[legacy[0]];
      this.journal.save(migrated);
      return legacy[1];
    };
    const entry = (id: number) => {
      const value = lookup(id);
      if (!value) throw new Error("任务尚未成功领取，禁止执行或回报");
      return value;
    };
    const send = async (id: number, endpoint: string, fields: object, result?: PublishResult, terminal = false) => {
      const key = this.key(account.id, id);
      const before = lookup(id);
      if (!before) return; // A failed claim must never modify somebody else's task.
      if (before.pending) {
        const wasTerminal = before.terminal;
        await this.flush(key);
        if (wasTerminal) return;
      }
      const current = entry(id);
      const next = result ?? current.result;
      const body = { ...claimIdentity(current.claim), ...fields, resultJson: next };
      this.save(key, { claim: current.claim, result: next, pending: { path: `${prefix}/rpa/${endpoint}`, body }, terminal });
      await this.flush(key);
    };
    const progress = (id: number, patch: PublishResult) => send(id, "progress", {}, { ...entry(id).result, ...patch });
    const fail = (id: number, status: string, stage: string, message: string) => {
      const value = lookup(id);
      return send(id, "failCallback", { rpaStatus: value?.result.pendingPublishBatch ? "CONFIRM_REQUIRED" : status, failStage: stage, errorMessage: formatAutomationErrorReport(message, { maxLength: 10_000 }) }, undefined, true);
    };
    return {
      syncSubmittedApplyIds: records => this.syncSubmittedApplyIds(account, records),
      resolveResource: async id => {
        await this.available(account);
        await this.completeResources(account, new Set([id]));
        const matches = (await this.tasks({ pinduoduoAccountId: account.id, rpaStatus: "READY" })).filter(task => task.id === id);
        if (matches.length !== 1) throw new Error("任务已被领取或状态变化，请刷新后重试");
        const claim = await this.api.request<RpaClaim>(`${prefix}/rpa/claim`, { accountTaskId: matches[0]!.id, pinduoduoAccountId: account.id, workerId: randomUUID() });
        claimIdentity(claim);
        if (claim.accountTaskId !== matches[0]!.id || claim.pinduoduoAccountId !== account.id) throw new Error("领取的账号或任务不匹配");
        this.save(this.key(account.id, id), { claim, result: clientResult(claim.resultJson) });
        if (claim.resultJson?.pendingPublishBatch) throw new Error("存在待确认发布批次，禁止自动重传");
        if (!claim.payloadJson.baiduPanResourceLink?.trim()) throw new Error("任务缺少完整素材链接，请在米苏后台导入 Excel 补齐");
        return claim.payloadJson.baiduPanResourceLink;
      },
      upsertFromApprovedList: async records => {
        const result = await this.api.request<{ errors?: Array<{ message?: string }> }>(`${prefix}/accountTask/syncApproved`, { pinduoduoAccountId: account.id, items: records.filter(item => item.id !== undefined).map(item => ({ platformApplyId: String(item.id), originalTitle: item.title, episodeCount: item.episodeCount })) });
        if (result.errors?.length) throw new Error(result.errors.map(item => item.message || JSON.stringify(item)).join("；"));
        await this.completeResources(account);
      },
      findProcessableRecords: async () => {
        for (const [key] of own()) await this.flush(key);
        return (await this.tasks({ pinduoduoAccountId: account.id, rpaStatus: "READY" })).map(task => {
          return this.record(task, [account]);
        });
      },
      recoverInterruptedRecords: async () => {
        const values = own();
        for (const [key, value] of values) {
          await this.flush(key);
          if (value.terminal) continue;
          await fail(value.claim.accountTaskId, "FAILED", "INTERRUPTED", "客户端上次执行中断，请核对断点后重新处理");
        }
        return values.length;
      },
      deleteByPlatformApplyIds: async () => 0,
      retainIncompleteCreatedTopics: async ids => (await this.tasks({ pinduoduoAccountId: account.id })).filter(task => ids.includes(Number(task.platformApplyId)) && task.rpaStatus !== "SUCCESS").map(task => Number(task.platformApplyId)),
      markDownloading: id => progress(id, { stage: "DOWNLOAD" }),
      markResourceSource: async () => {},
      markReady: id => progress(id, { stage: "OPEN_PAGE" }),
      markUploading: id => progress(id, { stage: "UPLOAD" }),
      markDramaCreated: (id, topicId) => progress(id, { stage: "BIND", topicId }),
      markInterrupted: id => fail(id, "FAILED", "INTERRUPTED", "客户端已停止，请核对断点后重新处理"),
      prepareUploadBatches: async (id, total, manifest, options) => {
        const previous = entry(id).result;
        const upgrade = await checkPinduoduoUploadCheckpoint(previous, total, manifest, options);
        await progress(id, { totalBatchCount: total, manifest, ...(upgrade ? { manifestUpgrade: upgrade } : {}) }); return previous.uploadedBatchCount ?? 0;
      },
      markPublishing: async (id, batch) => {
        await this.available(account);
        const previous = entry(id).result;
        if (previous.pendingPublishBatch || batch !== (previous.uploadedBatchCount ?? 0) + 1) throw new Error("发布批次不连续或存在待确认批次");
        await progress(id, { stage: "PUBLISH", pendingPublishBatch: batch });
      },
      markUploadBatchPublished: (id, count) => progress(id, { uploadedBatchCount: count, pendingPublishBatch: null }),
      markUploaded: async id => {
        const result = entry(id).result;
        if (!result.totalBatchCount || result.uploadedBatchCount !== result.totalBatchCount || result.pendingPublishBatch) throw new Error("全部批次尚未确认，禁止回报成功");
        await send(id, "successCallback", { rpaStatus: "SUCCESS" }, { ...result, pendingPublishBatch: null }, true);
      },
      markFailed: (id, stage, message) => fail(id, "FAILED", stage, message),
      markRejected: (id, message) => fail(id, "REJECTED", "VERIFY", message),
    };
  }
}
