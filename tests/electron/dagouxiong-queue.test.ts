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
  assert.throws(() => queue.remove(a.id), /只能移除/);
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
