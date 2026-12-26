import { randomUUID } from "node:crypto";
import path from "node:path";
import type PQueue from "p-queue";
import { studioMessage } from "@dramabridge/dagouxiong-automation";
import type { StudioJob } from "../../../src/platforms/wechat-drama/service";
import type { StudioJobRepository } from "../../storage/dagouxiong-jobs";

type StudioSession = { shareText?: string; erasedFolder?: string };
export type RecordVideo = (
  job: Pick<StudioJob, "id" | "root"> & StudioSession & {
    signal: AbortSignal;
    onErased: (folder: string) => Promise<void>;
  },
  progress: (stage: number, message: string, fraction?: number) => void,
) => Promise<string>;

type StudioInput = { root: string; shareText?: string };

function directoryKey(root: string) {
  const resolved = path.resolve(root);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const active = (job: StudioJob) => job.status !== "failed" && job.status !== "complete";

export class StudioQueue {
  private jobs: StudioJob[] = [];
  private readonly sessions = new WeakMap<StudioJob, StudioSession>();
  private readonly controllers = new WeakMap<StudioJob, AbortController>();
  private stopping = false;

  constructor(
    private readonly worker: PQueue,
    private readonly record: RecordVideo,
    private readonly publish: (jobs: StudioJob[]) => void,
    private readonly repository?: StudioJobRepository,
  ) {
    for (const { job, shareText, erasedFolder, savedAt } of repository?.load() ?? []) {
      this.sessions.set(job, { shareText, erasedFolder });
      // A previous process owns no live workbench. Never submit paid work on startup.
      if (active(job) && job.status !== "paused") {
        if (job.startedAt !== undefined) {
          job.elapsedMs = (job.elapsedMs ?? 0) + Math.max(0, savedAt - job.startedAt);
          job.startedAt = undefined;
        }
        job.status = "paused";
        repository?.update(job, erasedFolder);
      }
      this.jobs.push(job);
    }
  }

  shutdown() {
    this.stopping = true;
    for (const job of this.jobs) {
      if (!active(job)) continue;
      this.controllers.get(job)?.abort();
      if (job.status === "running" || job.status === "pausing")
        this.repository?.update(job, this.sessions.get(job)?.erasedFolder);
    }
  }

  private session(job: StudioJob) {
    const session = this.sessions.get(job)!;
    if (job.source === "baidu" && !session.shareText)
      throw new Error("无法读取已保存的百度网盘链接，请删除该任务并重新添加链接");
    return session;
  }

  list() {
    return this.jobs.map(job => ({ ...job }));
  }

  add(roots: string[]) {
    return this.enqueue(roots.map(root => ({ root })));
  }

  addBaidu(root: string, shareText: string) {
    return this.enqueue([{ root, shareText }]);
  }

  private enqueue(inputs: StudioInput[], retry?: StudioJob) {
    if (this.stopping) throw new Error("应用正在退出");
    const existing = new Set(this.jobs.filter(active).map(job => directoryKey(job.root)));
    const added: StudioJob[] = [];
    for (const { root, shareText } of inputs) {
      const key = directoryKey(root);
      if (existing.has(key)) continue;
      existing.add(key);
      const job: StudioJob = {
        id: randomUUID(), root, title: path.basename(root) || root,
        source: shareText ? "baidu" : undefined,
        status: "queued", stage: shareText ? -1 : 0, createdAt: Date.now(), message: "",
      };
      this.sessions.set(job, { shareText });
      added.push(job);
    }
    if (added.length) {
      this.repository?.append(added.map(job => ({ job, ...this.session(job) })), retry?.id);
      if (retry) this.jobs.splice(this.jobs.indexOf(retry), 1);
      this.jobs.push(...added);
      this.publish(this.list());
      for (const job of added) this.schedule(job);
    }
    return { added: added.length, skipped: inputs.length - added.length };
  }

  private schedule(job: StudioJob) {
    // Each queue entry gets a fresh signal. Keep the worker slot until the
    // workbench actually closes, even if the user has requested a stop.
    const controller = new AbortController();
    this.controllers.set(job, controller);
    void this.worker.add(() => this.run(job, controller.signal)).catch(error => {
      if (this.stopping || !this.jobs.includes(job)) return;
      job.status = "failed";
      job.finishedAt = Date.now();
      job.message = "任务记录保存失败，" + studioMessage(error);
      this.publish(this.list());
    });
  }

  pause(id: string) {
    const job = this.jobs.find(item => item.id === id);
    if (job?.status !== "queued" && job?.status !== "running") throw new Error("只能暂停排队中或处理中的任务");
    const status = job.status === "queued" ? "paused" : "pausing";
    this.repository?.update({ ...job, status }, this.sessions.get(job)?.erasedFolder);
    job.status = status;
    this.controllers.get(job)?.abort();
    this.publish(this.list());
  }

  resume(id: string) {
    if (this.stopping) throw new Error("应用正在退出");
    const job = this.jobs.find(item => item.id === id);
    if (job?.status !== "paused") throw new Error("只能继续已暂停的任务");
    this.repository?.append([{ job: { ...job, status: "queued" }, ...this.session(job) }], id);
    this.jobs.splice(this.jobs.indexOf(job), 1);
    this.jobs.push(job);
    job.status = "queued";
    this.publish(this.list());
    this.schedule(job);
  }

  remove(id: string) {
    const job = this.jobs.find(item => item.id === id);
    if (!job) return;
    this.repository?.remove([job]);
    this.jobs.splice(this.jobs.indexOf(job), 1);
    this.controllers.get(job)?.abort();
    this.publish(this.list());
  }

  retry(id: string) {
    const job = this.jobs.find(item => item.id === id);
    if (job?.status !== "failed") throw new Error("只能重试失败的任务");
    if (!this.enqueue([{ root: job.root, shareText: this.session(job).shareText }], job).added) {
      throw new Error("该剧已在队列中");
    }
  }

  clearHistory() {
    this.repository?.remove(this.jobs.filter(job => !active(job)));
    this.jobs = this.jobs.filter(active);
    this.publish(this.list());
  }

  output(id: string) {
    const output = this.jobs.find(job => job.id === id)?.output;
    if (!output) throw new Error("该任务还没有生成工作台录屏");
    return output;
  }

  private async run(job: StudioJob, signal: AbortSignal) {
    if (signal.aborted) return;
    const session = this.session(job);
    job.status = "running";
    job.startedAt = Date.now();
    this.repository?.update(job, session.erasedFolder);
    let lastSaved = 0;
    this.publish(this.list());
    try {
      const output = await this.record({
        id: job.id, root: job.root, ...session, signal,
        onErased: async folder => {
          if (this.stopping || !this.jobs.includes(job)) return;
          session.erasedFolder = folder;
          this.repository?.update(job, folder);
        },
      }, (stage, message, fraction) => {
        if (signal.aborted || job.status !== "running") return;
        const stageChanged = stage !== job.stage;
        if (stageChanged) job.stageFraction = undefined;
        if (fraction !== undefined && Number.isFinite(fraction)) {
          // A workbench phase may restart with a smaller count. Only the
          // stage transition confirms completion of the whole step.
          job.stageFraction = Math.max(job.stageFraction ?? 0, Math.min(0.99, fraction));
        }
        job.stage = stage;
        job.message = message;
        // Frame-level updates are frequent. Save stage changes immediately.
        if (stageChanged || Date.now() - lastSaved >= 1000) {
          this.repository?.update(job, session.erasedFolder);
          lastSaved = Date.now();
        }
        this.publish(this.list());
      });
      if (signal.aborted) return;
      job.output = output;
      job.status = "complete";
      job.stage = 4;
      job.stageFraction = undefined;
      job.message = "";
    } catch (error) {
      if (signal.aborted) return;
      job.status = "failed";
      job.message = studioMessage(error);
    } finally {
      if (signal.aborted && !this.stopping && this.jobs.includes(job)) {
        job.elapsedMs = (job.elapsedMs ?? 0) + Date.now() - job.startedAt;
        job.startedAt = undefined;
        job.status = "paused";
        this.repository?.update(job, session.erasedFolder);
        this.publish(this.list());
      }
    }
    job.finishedAt = Date.now();
    this.repository?.update(job);
    this.publish(this.list());
  }
}
