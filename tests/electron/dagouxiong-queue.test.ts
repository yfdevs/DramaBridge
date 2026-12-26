import assert from "node:assert/strict";
import test from "node:test";
import PQueue from "p-queue";
import { StudioQueue } from "../../electron/platforms/wechat-drama/studio-queue";
import type { StudioJob } from "../../src/platforms/wechat-drama/service";

test("Baidu jobs use the same queue and preserve the share for retry without publishing it", async () => {
  const worker = new PQueue({ concurrency: 1 });
  const shareText = "https://pan.baidu.com/s/example?pwd=1234";
  const calls: Array<string | undefined> = [];
  const snapshots: StudioJob[][] = [];
  const queue = new StudioQueue(worker, async (job, progress) => {
    calls.push(job.shareText);
    if (job.shareText) progress(-1, "正在下载");
    if (calls.length === 1) throw new Error("网盘下载失败");
    return job.root + ".mp4";
  }, jobs => snapshots.push(jobs));
  assert.deepEqual(queue.addBaidu("网盘剧目", shareText), { added: 1, skipped: 0 });
  assert.deepEqual(queue.addBaidu("网盘剧目", shareText), { added: 0, skipped: 1 });
  queue.add(["本地剧目"]);
  await worker.onIdle();
  const failed = queue.list()[0]!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.stage, -1);
  queue.retry(failed.id);
  await worker.onIdle();
  assert.deepEqual(calls, [shareText, undefined, shareText]);
  assert.equal(queue.list().at(-1)?.status, "complete");
  assert.equal(queue.list().at(-1)?.source, "baidu");
  assert.ok(!JSON.stringify(snapshots).includes(shareText));
});

test("studio accepts more directories during processing, skips duplicates and never overlaps recordings", async () => {
  const worker = new PQueue({ concurrency: 1 });
  const first = Promise.withResolvers<void>();
  const started: string[] = [];
  const snapshots: StudioJob[][] = [];
  const queue = new StudioQueue(worker, async ({ root }, progress) => {
    started.push(root);
    if (root === "甲") {
      progress(1, "擦除字幕", 0.5);
      await first.promise;
    }
    return root + ".mp4";
  }, jobs => snapshots.push(jobs));

  assert.deepEqual(queue.add(["甲", "乙", "乙"]), { added: 2, skipped: 1 });
  const [a, b] = queue.list();
  assert.equal(a.stageFraction, 0.5);
  assert.equal(b.startedAt, undefined);
  assert.deepEqual(queue.add(["甲", "./乙", "丙"]), { added: 1, skipped: 2 });
  assert.throws(() => queue.output(b.id), /还没有/);
  queue.remove(b.id);
  queue.add(["乙"]);
  queue.clearHistory();
  assert.deepEqual(started, ["甲"]);
  assert.deepEqual(queue.list().map(job => job.status), ["running", "queued", "queued"]);
  first.resolve();
  await worker.onIdle();

  assert.deepEqual(started, ["甲", "丙", "乙"]);
  assert.ok(snapshots.every(jobs => jobs.filter(job => job.status === "running").length <= 1));
  assert.ok(queue.list().every(job => job.stage === 4 && job.status === "complete" && job.finishedAt));
  assert.equal(queue.output(a.id), "甲.mp4");
  assert.equal(queue.output(queue.list()[1].id), "丙.mp4");
  assert.throws(() => queue.output(b.id));
  queue.clearHistory();
  assert.deepEqual(queue.list(), []);
});

test("a failed studio job retains progress, continues with the next directory and can be retried at the end", async () => {
  const worker = new PQueue({ concurrency: 1 });
  const started: string[] = [];
  const queue = new StudioQueue(worker, async ({ root }, progress) => {
    started.push(root);
    if (started.length === 1) {
      progress(1, "擦除字幕", 1);
      progress(2, "生成资产图", 0.6);
      progress(2, "续做资产", 0.1);
      throw new Error("生成失败 api_key=secret");
    }
    return root + ".mp4";
  }, () => {});

  queue.add(["甲", "乙"]);
  await worker.onIdle();
  const [failed, done] = queue.list();
  assert.equal(failed.status, "failed");
  assert.equal(failed.stageFraction, 0.6);
  assert.doesNotMatch(failed.message, /secret/);
  assert.equal(done.status, "complete");
  assert.throws(() => queue.retry(done.id));
  queue.add(["丙"]);
  queue.retry(failed.id);
  assert.throws(() => queue.retry(failed.id));
  await worker.onIdle();
  assert.deepEqual(started, ["甲", "乙", "丙", "甲"]);
  assert.ok(queue.list().every(job => job.status === "complete" && job.id !== failed.id));
});

test("manual jobs wait for the shared workbench and skip removed items", async () => {
  const worker = new PQueue({ concurrency: 1 });
  const release = Promise.withResolvers<void>();
  const automatic = worker.add(() => release.promise);
  const started: string[] = [];
  const queue = new StudioQueue(worker, async ({ root }) => {
    started.push(root);
    return root + ".mp4";
  }, () => {});
  queue.add(["甲", "乙"]);
  assert.deepEqual(started, []);
  queue.remove(queue.list()[0].id);
  release.resolve();
  await automatic;
  await worker.onIdle();
  assert.deepEqual(started, ["乙"]);
});

test("waiting jobs resume once at the tail, and paused jobs survive history cleanup", async () => {
  const worker = new PQueue({ concurrency: 1, autoStart: false });
  const started: string[] = [];
  const queue = new StudioQueue(worker, async ({ root }) => {
    started.push(root);
    return root;
  }, () => {});
  queue.add(["甲", "乙", "丙"]);
  const [a, b] = queue.list();
  queue.pause(a.id);
  queue.pause(b.id);
  assert.equal(queue.add(["甲"]).skipped, 1);
  queue.resume(a.id);
  assert.throws(() => queue.resume(a.id), /已暂停/);
  worker.start();
  await worker.onIdle();
  assert.deepEqual(started, ["丙", "甲"]);
  queue.remove(a.id);
  assert.throws(() => queue.output(a.id));
  queue.clearHistory();
  assert.deepEqual(queue.list().map(job => job.status), ["paused"]);
  queue.remove(b.id);
  assert.deepEqual(queue.list(), []);
});

test("pause waits for cleanup, then resumes the same Baidu job with its private checkpoint", async () => {
  const worker = new PQueue({ concurrency: 1 });
  const release = Promise.withResolvers<void>();
  const started: string[] = [];
  const snapshots: StudioJob[][] = [];
  let staleProgress!: () => void;
  let firstSignal!: AbortSignal;
  const queue = new StudioQueue(worker, async (job, progress) => {
    started.push(job.root);
    if (started.length === 1) {
      firstSignal = job.signal;
      staleProgress = () => progress(3, "过期进度");
      progress(2, "生成分镜", 0.5);
      await job.onErased("private-folder");
      await release.promise;
      job.signal.throwIfAborted();
    } else if (job.root === "甲") {
      assert.equal(job.shareText, "private-link");
      assert.equal(job.erasedFolder, "private-folder");
      assert.equal(job.signal.aborted, false);
      staleProgress();
    }
    return job.root;
  }, jobs => snapshots.push(jobs));
  queue.addBaidu("甲", "private-link");
  queue.add(["乙"]);
  const id = queue.list()[0].id;
  queue.pause(id);
  assert.ok(firstSignal.aborted);
  assert.equal(queue.list()[0].status, "pausing");
  assert.throws(() => queue.resume(id));
  assert.deepEqual(started, ["甲"]);
  release.resolve();
  await worker.onIdle();
  const paused = queue.list()[0];
  assert.equal(paused.status, "paused");
  assert.equal(paused.stageFraction, 0.5);
  assert.equal(paused.startedAt, undefined);
  assert.ok(paused.elapsedMs! >= 0);
  queue.resume(id);
  await worker.onIdle();
  assert.deepEqual(started, ["甲", "乙", "甲"]);
  assert.equal(queue.output(id), "甲");
  assert.doesNotMatch(JSON.stringify(snapshots), /private-|过期进度|failed/);
});

test("deleting a running job ignores late completion without releasing the workbench early", async () => {
  const worker = new PQueue({ concurrency: 1 });
  const release = Promise.withResolvers<void>();
  let signal!: AbortSignal;
  const started: string[] = [];
  const queue = new StudioQueue(worker, async (job, progress) => {
    started.push(job.root);
    if (started.length === 1) {
      signal = job.signal;
      await release.promise;
      progress(3, "录制结束");
      return "旧文件";
    }
    return "新文件";
  }, () => {});
  queue.add(["甲", "乙"]);
  const id = queue.list()[0].id;
  queue.remove(id);
  assert.ok(signal.aborted);
  queue.add(["甲"]);
  assert.deepEqual(started, ["甲"]);
  release.resolve();
  await worker.onIdle();
  assert.deepEqual(started, ["甲", "乙", "甲"]);
  assert.deepEqual(queue.list().map(job => job.output), ["新文件", "新文件"]);
  assert.throws(() => queue.output(id));
});
