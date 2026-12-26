import { randomUUID } from "node:crypto";
import path from "node:path";
import type PQueue from "p-queue";
import { studioMessage } from "@dramabridge/dagouxiong-automation";
import type { StudioJob } from "../../../src/platforms/wechat-drama/service";

type RecordVideo = (
  job: Pick<StudioJob, "id" | "root"> & { shareText?: string },
  progress: (stage: number, message: string, fraction?: number) => void,
) => Promise<string>;

type StudioInput = { root: string; shareText?: string };

function directoryKey(root: string) {
  const resolved = path.resolve(root);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const active = (job: StudioJob) => job.status === "queued" || job.status === "running";

export class StudioQueue {
  private jobs: StudioJob[] = [];
  private readonly shares = new WeakMap<StudioJob, string>();

  constructor(
    private readonly worker: PQueue,
    private readonly record: RecordVideo,
    private readonly publish: (jobs: StudioJob[]) => void,
  ) {}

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
      if (shareText) this.shares.set(job, shareText);
      added.push(job);
    }
    if (added.length) {
      if (retry) this.jobs.splice(this.jobs.indexOf(retry), 1);
      this.jobs.push(...added);
      this.publish(this.list());
      for (const job of added) void this.worker.add(() => this.run(job));
    }
    return { added: added.length, skipped: inputs.length - added.length };
  }

  remove(id: string) {
    const job = this.jobs.find(item => item.id === id);
    if (job?.status !== "queued") throw new Error("只能移除等待中的任务");
    this.jobs.splice(this.jobs.indexOf(job), 1);
    this.publish(this.list());
  }

  retry(id: string) {
    const job = this.jobs.find(item => item.id === id);
    if (job?.status !== "failed") throw new Error("只能重试失败的任务");
    if (!this.enqueue([{ root: job.root, shareText: this.shares.get(job) }], job).added) {
      throw new Error("该剧已在队列中");
    }
  }

  clearHistory() {
    this.jobs = this.jobs.filter(active);
    this.publish(this.list());
  }

  output(id: string) {
    const output = this.jobs.find(job => job.id === id)?.output;
    if (!output) throw new Error("该任务还没有生成工作台录屏");
    return output;
  }

  private async run(job: StudioJob) {
    // Removing a waiting item invalidates its scheduled callback, even if the
    // same directory was subsequently added again.
    if (!this.jobs.includes(job)) return;
    job.status = "running";
    job.startedAt = Date.now();
    this.publish(this.list());
    try {
      job.output = await this.record({ id: job.id, root: job.root, shareText: this.shares.get(job) }, (stage, message, fraction) => {
        if (job.status !== "running") return;
        if (stage !== job.stage) job.stageFraction = undefined;
        if (fraction !== undefined && Number.isFinite(fraction)) {
          // A workbench phase may restart with a smaller count. Only the
          // stage transition confirms completion of the whole step.
          job.stageFraction = Math.max(job.stageFraction ?? 0, Math.min(0.99, fraction));
        }
        job.stage = stage;
        job.message = message;
        this.publish(this.list());
      });
      job.status = "complete";
      job.stage = 4;
      job.stageFraction = undefined;
      job.message = "";
    } catch (error) {
      job.status = "failed";
      job.message = studioMessage(error);
    }
    job.finishedAt = Date.now();
    this.publish(this.list());
  }
}
