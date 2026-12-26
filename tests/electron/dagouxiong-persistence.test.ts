import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import PQueue from "p-queue";
import { StudioQueue } from "../../electron/platforms/wechat-drama/studio-queue";
import { StudioJobRepository } from "../../electron/storage/dagouxiong-jobs";

const link = "https://pan.baidu.com/s/example?pwd=1234";
const secrets = {
  isEncryptionAvailable: () => true,
  encryptString(value: string) {
    assert.equal(value, link);
    return Buffer.from("encrypted");
  },
  decryptString(value: Buffer) {
    assert.equal(value.toString(), "encrypted");
    return link;
  },
};

test("desktop restart restores SQLite order, history, private sources and the last completed erase", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "studio-queue-"));
  const file = path.join(directory, "automation.sqlite");
  let db = new Database(file);
  t.after(async () => {
    if (db.open) db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const worker = new PQueue({ concurrency: 1 });
  const checkpoint = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const queue = new StudioQueue(worker, async (job, progress) => {
    if (job.root === "失败") throw new Error("无法启动");
    if (job.shareText) {
      await job.onErased("private-erased");
      progress(2, "分镜", 0.45);
      checkpoint.resolve();
      await release.promise;
      job.signal.throwIfAborted();
    }
    return job.root + ".mp4";
  }, () => {}, new StudioJobRepository(db, secrets));
  queue.add(["完成", "失败"]);
  queue.addBaidu("网盘", link);
  queue.add(["排队", "暂停", "删除"]);
  await checkpoint.promise;
  const [done, failed, running, waiting, paused, removed] = queue.list();
  queue.pause(paused.id);
  queue.remove(removed.id);
  queue.shutdown();
  release.resolve();
  await worker.onIdle();
  assert.equal(db.serialize().includes(Buffer.from(link)), false);
  db.close();

  db = new Database(file);
  const repo = new StudioJobRepository(db, secrets);
  const runs: string[] = [];
  const restored = new StudioQueue(worker, async job => {
    runs.push(job.root);
    if (job.root === "网盘") {
      assert.equal(job.shareText, link);
      assert.equal(job.erasedFolder, "private-erased");
    }
    return job.root + ".mp4";
  }, () => {}, repo);
  assert.deepEqual(runs, []);
  assert.deepEqual(restored.list().map(job => job.id), [done, failed, running, waiting, paused].map(j => j.id));
  assert.deepEqual(restored.list().map(job => job.status), ["complete", "failed", "paused", "paused", "paused"]);
  assert.equal(restored.output(done.id), "完成.mp4");
  assert.equal(restored.list()[1].message, "无法启动");
  assert.equal(restored.list()[2].startedAt, undefined);
  assert.equal(restored.list()[2].stageFraction, 0.45);
  assert.doesNotMatch(JSON.stringify(restored.list()), /private-erased|pwd=1234/);
  assert.equal(restored.add(["排队"]).skipped, 1);
  restored.resume(running.id);
  restored.retry(failed.id);
  await worker.onIdle();
  assert.deepEqual(runs, ["网盘", "失败"]);
  assert.equal(restored.output(running.id), "网盘.mp4");
  assert.deepEqual(repo.load().map(({ job }) => job.root), ["完成", "排队", "暂停", "网盘", "失败"]);
  restored.clearHistory();
  assert.deepEqual(repo.load().map(({ job }) => job.id), [waiting.id, paused.id]);
});

test("a crash during pause recovers elapsed time only through the last save and retains the encrypted row", () => {
  const db = new Database(":memory:");
  try {
    const repo = new StudioJobRepository(db, secrets);
    const job = {
      id: "id", title: "甲", root: "甲", status: "pausing", stage: 1, message: "",
      createdAt: 1, elapsedMs: 100, startedAt: 200, source: "baidu",
    } as const;
    repo.append([{ job, shareText: link }]);
    db.exec("UPDATE dagouxiong_jobs SET saved_at = 450");
    const unavailable = new StudioJobRepository(db, { ...secrets, decryptString: () => { throw new Error("locked"); } });
    const queue = new StudioQueue(new PQueue(), async () => assert.fail(), () => {}, unavailable);
    assert.equal(queue.list()[0].status, "paused");
    assert.equal(queue.list()[0].elapsedMs, 350);
    assert.throws(() => queue.resume(job.id), /重新添加链接/);
    assert.equal(repo.load()[0].shareText, link);
    queue.remove(job.id);
    repo.update(job);
    assert.deepEqual(repo.load(), []);
  } finally {
    db.close();
  }
});
