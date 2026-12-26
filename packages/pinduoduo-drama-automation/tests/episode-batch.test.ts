import { PinduoduoBindingPending } from "../src/shared/binding-pending.js";
import { PinduoduoLoginRequiredError } from "../src/shared/login-required.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import {
  appendEntries,
  checkBatch,
  deleteRepairTask,
  episodeStatus,
  recordEditPlan,
  episodeRecords,
  handoffEpisode,
  listEpisodeHistory,
  processRepairQueue,
  queuedBatch,
  type Entry,
} from "../src/repair/episode-journal.js";
import {
  expectedOrder,
  uploadDramaBatch,
  verifyBatch,
  matchPublishedBatch,
  matchReturnedBatch,
} from "../src/repair/episode-batch.js";
import { episodeFileName } from "../src/repair/episode-media.js";
import { renderedPlan } from "../src/repair/edit-plan.js";
import { readRebuild, saveRebuild } from "../src/repair/rebuild-log.js";
import { resolveEpisodes } from "../src/repair/episode-works.js";
import { inspectRepairReceipts } from "../src/repair/receipt-inspection.js";

const accountKey = "a".repeat(64),
  uid = "123",
  topic = "555",
  title = "甲剧";
const sha = createHash("sha256").update("ok").digest("hex");
const order = ["1001", "1003"];
const d = resolveEpisodes(
  {
    topic_id: topic,
    topic_title: title,
    status: 1,
    feeds_count: 2,
    order,
    feed_list: order.map((feed_id, i) => ({
      feed_id,
      desc: title + "-" + (i ? 3 : 1),
      publish_time: 100,
      status: i ? 3 : 1,
    })),
  },
  [{ feedId: "1002", desc: title + "-第2集.", status: 202, publishTime: 100 }],
  [],
  3,
);
const entry = (position: number, stage: Entry["stage"]): Entry => ({
  feedId: String(1000 + position),
  position,
  title,
  desc: title + "-" + position,
  order,
  unbound: position === 2,
  count: 3,
  sha,
  stage,
  editPlan: "剪去重复片段",
  editPlanSha: sha,
  time: Date.now(),
  declaration: stage === "ready" ? undefined : 1,
});
test("only an explicitly queued recut may recover the exact rejection hidden by an approved unbound work", () => {
  const old = { feedId: "1002", desc: title + "-第2集.", status: 205, publishTime: 100 };
  const approved = { ...old, feedId: "2022", status: 300, publishTime: 200 };
  const resolve = (id: string) => resolveEpisodes(d, [old], [old, approved], 3, new Map([[id, 2]]))
    .sources.find(ep => ep.position === 2);
  assert.equal(resolve("2022"), undefined);
  assert.equal(resolve("1002")?.feedId, old.feedId);
  assert.equal(resolve("1002")?.recut, true);
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "drama-queue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, accountKey, uid, topic);
  await mkdir(dir, { recursive: true });
  const journal = join(dir, "history.jsonl");
  const ready = async (n: number) => {
    const ep = entry(n, "ready");
    const folder = join(dir, ep.feedId, "已验收", sha);
    await mkdir(folder, { recursive: true });
    const video = join(folder, episodeFileName(title, n));
    await writeFile(video, "ok");
    await appendEntries(journal, [ep]);
    return {
      input: { accountKey, uid, topic, feedId: ep.feedId, position: n, sha, declaration: 1 },
      video,
    };
  };
  return { root, dir, journal, ready };
}

test("a recut of a rejected unbound upload replaces its exact predecessor in the queue", async t => {
  const { root, journal } = await fixture(t);
  const old: Entry = {
    ...entry(2, "rejected"), feedId: "9002", newId: "1002", recoveryState: "editing",
    sha: "b".repeat(64), editPlanSha: "b".repeat(64), time: Date.now() - 10000,
  };
  const recut = entry(2, "pending_upload");
  await appendEntries(journal, [old, recut, { ...entry(3, "approved"), newId: "8003" }]);
  const before = await readFile(journal, "utf8");
  const [drama] = await listEpisodeHistory(root);
  assert.equal(drama!.batch.ready, true);
  assert.equal(drama!.batch.total, 1);
  assert.equal(drama!.recoveryState, undefined);
  const calls: string[] = [];
  await processRepairQueue(root, async request => {
    calls.push(request.action);
    if (request.action === "get") return { topic, title, auditStatus: 1 };
    assert.deepEqual(verifyBatch(d, await episodeRecords(journal), request.batch as ReturnType<typeof queuedBatch>)
      .map(ep => ep.feedId), ["1002"]);
  }, () => false);
  assert.deepEqual(calls, ["get", "upload"]);
  assert.equal(await readFile(journal, "utf8"), before);
});

test("same position alone, an unchanged file or a bound original cannot retire a rejection", async t => {
  const { journal } = await fixture(t);
  const old = { ...entry(2, "rejected"), feedId: "9002", newId: "1002", time: Date.now() - 10000 };
  for (const other of [old, { ...old, sha: "a".repeat(64), newId: "9999" },
    { ...old, sha: "a".repeat(64), unbound: false }]) {
    await appendEntries(journal, [other, entry(2, "pending_upload")]);
    assert.equal((await episodeRecords(journal)).size, 2);
    assert.deepEqual(queuedBatch((await episodeRecords(journal)).values()), []);
  }
});

test("recuts clear only their matching rejection holds and require fresh authorization on title failure", async t => {
  const { root, journal } = await fixture(t);
  const old = { ...entry(2, "rejected"), time: 1, newId: "8002", sha: "a".repeat(64) };
  const approved: Entry = { ...entry(1, "approved"), newId: "8001", recoveryState: "editing",
    recoveryIssues: [{ topic, position: 2, feedId: "8002", reason: "未通过" }] };
  await appendEntries(journal, [approved, old, { ...entry(2, "pending_upload"), sha: old.sha, editPlanSha: old.sha }]);
  assert.equal((await listEpisodeHistory(root))[0]!.recoveryState, "editing");
  await appendEntries(journal, [{ ...entry(2, "pending_upload"), allowRebuild: false }]);
  const calls: string[] = [];
  const run = async ({ action }: { action: string }) => {
    calls.push(action);
    return { uid, topic, title, auditStatus: 2 };
  };
  await processRepairQueue(root, run, () => false);
  await processRepairQueue(root, run, () => false);
  const drama = (await listEpisodeHistory(root))[0]!;
  assert.deepEqual(calls, ["get"]);
  assert.equal(drama.auditStatus, 2);
  assert.match(drama.recoveryNote!, /授权/);
  assert.equal(drama.episodes[1]!.stage, "pending_upload");
});

test("a newer editable file holds both queued upload and automatic replacement of the old receipt", async t => {
  const { root, journal, dir } = await fixture(t);
  const folder = join(dir, "1002", "成片");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, episodeFileName(title, 2)), "final cut");
  const calls: string[] = [];
  for (const stage of ["pending_upload", "approved"] as const) {
    await appendEntries(journal, [{ ...entry(2, "ready"), time: 1 },
      { ...entry(2, stage), newId: stage === "approved" ? "8002" : undefined }]);
    await processRepairQueue(root, async cmd => { calls.push(cmd.action); }, () => false);
    assert.match((await listEpisodeHistory(root))[0]!.batch.hold!, /验收新版/);
  }
  assert.deepEqual(calls, []);
});

test("automatic blank-number recovery adds only verified episodes, downloads them and never uploads unfinished edits", async t => {
  const { root, journal } = await fixture(t);
  await appendEntries(journal, [{ ...entry(1, "ready"), auditStatus: 2, hold: "2 条问题作品需核对，作品名称缺少明确集号。已暂停整剧补传" }]);
  const calls: string[] = [];
  await processRepairQueue(root, async request => {
    calls.push(request.action);
    if (request.action === "discover_numbers") return { matched: 1, total: 2, results: [{ feedId: "1002" }, { feedId: "1003", reason: "未唯一匹配" }] };
    if (request.action === "create") {
      await appendEntries(journal, [{ ...entry(2, "queued"), auditStatus: 2, hold: "1 条问题作品需核对，作品名称缺少明确集号。已暂停整剧补传" }]);
      return { added: [2] };
    }
    if (request.action === "download") {
      assert.deepEqual(request.positions, [2]);
      await appendEntries(journal, [{ ...(await episodeRecords(journal)).get("1002")!, stage: "downloaded" }]);
      return {};
    }
    throw Error("must not upload incomplete edits");
  }, () => false);
  assert.deepEqual(calls, ["discover_numbers", "create", "download"]);
  await processRepairQueue(root, async () => { throw Error("must not retry identification on every worker tick"); }, () => false);
  assert.ok([...(await episodeRecords(journal)).values()].every(ep => ep.numberCheckAt));
});

test("stopping after number identification resumes task reconciliation without waiting for the failure cooldown", async t => {
  const { root, journal } = await fixture(t);
  await appendEntries(journal, [{ ...entry(1, "ready"), auditStatus: 2,
    hold: "1 条问题作品需核对，作品名称缺少明确集号。已暂停整剧补传",
    numberCheckAt: Date.now(), numberCheckPending: true,
  }]);
  const calls: string[] = [];
  await processRepairQueue(root, async request => {
    calls.push(request.action);
    if (request.action === "discover_numbers") return { matched: 0, total: 0, results: [] };
    if (request.action === "create") {
      await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({ ...ep, hold: undefined })));
      return { added: [] };
    }
    throw Error("must not upload without rebuild authorization");
  }, () => false);
  assert.deepEqual(calls, ["discover_numbers", "create"]);
  assert.ok([...(await episodeRecords(journal)).values()].every(ep => ep.numberCheckPending === false));
});

test("deleting a task cancels its local queue, keeps all media and plans, and allows a fresh task", async (t) => {
  const { root, dir, ready, journal } = await fixture(t);
  const { input, video } = await ready(1);
  const source = join(dir, input.feedId, "原片.mp4");
  const edit = join(dir, input.feedId, "成片.mp4");
  await writeFile(source, "source");
  await writeFile(edit, "edit");
  await handoffEpisode(root, input);
  const [row] = await listEpisodeHistory(root);
  assert.ok(row?.batch.ready);
  const request = { accountKey, uid, topic, revision: row.revision, confirmed: true };
  await assert.rejects(deleteRepairTask(root, { ...request, confirmed: false }));
  await assert.rejects(deleteRepairTask(root, { ...request, topic: "../555" }));
  assert.equal((await listEpisodeHistory(root)).length, 1);
  const other = join(root, "b".repeat(64), uid, topic);
  await mkdir(other, { recursive: true });
  await appendEntries(join(other, "history.jsonl"), [entry(1, "queued")]);
  assert.deepEqual(await deleteRepairTask(root, request), { deleted: true, episodes: 1 });
  assert.equal((await episodeRecords(journal)).size, 0);
  const [archive] = (await readdir(dir)).filter((path) => path.startsWith("archived-"));
  const saved = await episodeRecords(join(dir, archive!, "history.jsonl"));
  assert.equal(saved.get(input.feedId)?.editPlan, "剪去重复片段");
  assert.equal(await readFile(source, "utf8"), "source");
  assert.equal(await readFile(edit, "utf8"), "edit");
  assert.equal(await readFile(video, "utf8"), "ok");
  assert.deepEqual(
    (await listEpisodeHistory(root)).map((r) => r.accountKey),
    ["b".repeat(64)],
  );
  const commands: unknown[] = [];
  await processRepairQueue(
    root,
    async (command) => commands.push(command),
    () => false,
  );
  assert.deepEqual(commands, []);
  await assert.rejects(deleteRepairTask(root, request), /已删除/);
  await appendEntries(journal, [entry(2, "queued")]);
  await assert.rejects(deleteRepairTask(root, request), /已更新/);
  assert.deepEqual([...(await episodeRecords(journal)).keys()], ["1002"]);
});

test("a pending receipt, interrupted rebuild or corrupt checkpoint cannot be removed", async (t) => {
  const { root, dir, journal } = await fixture(t);
  const remove = async () => {
    const [row] = await listEpisodeHistory(root);
    assert.ok(row);
    return deleteRepairTask(root, {
      accountKey,
      uid,
      topic,
      revision: row.revision,
      confirmed: true,
    });
  };
  for (const stage of ["sending", "replacing"] as const) {
    await appendEntries(journal, [entry(1, stage)]);
    await assert.rejects(remove(), /待核对/);
  }
  await appendEntries(journal, [entry(1, "upload_failed")]);
  const state = await saveRebuild(dir, {
    uid,
    topic,
    title,
    count: 1,
    batchKey: sha,
    manifest: sha,
    folder: "full-test",
    publishedIds: [],
    phase: "deleting",
    updatedAt: 1,
  });
  await assert.rejects(remove(), /重建尚未完成/);
  await writeFile(join(dir, "rebuild.jsonl"), "bad\n");
  await assert.rejects(remove(), /记录异常/);
  await saveRebuild(dir, { ...state, phase: "done", publishedIds: ["222"], newTopic: "556" });
  await assert.rejects(remove(), /重建尚未完成/);
  await appendEntries(journal, [{ ...entry(1, "rebuilt"), newTopic: "556", newId: "222" }]);
  await remove();
  assert.equal(await readRebuild(dir), undefined);
  const archive = (await readdir(dir)).find((path) => path.startsWith("archived-"));
  assert.equal((await readRebuild(join(dir, archive!)))?.phase, "done");
  assert.deepEqual(await listEpisodeHistory(root), []);
});

test("ordinary-only handoff persists and a failed drama never enters the queue", async (t) => {
  const { root, journal, ready } = await fixture(t);
  const { input } = await ready(3);
  await appendEntries(journal, [{ ...entry(3, "ready"), auditStatus: 2 }]);
  await assert.rejects(handoffEpisode(root, { ...input, allowRebuild: false }), /仅授权普通补传/);
  await assert.rejects(handoffEpisode(root, input), /allowRebuild=true/);
  // A new edit can still carry an approval from an older client.
  await appendEntries(journal, [{ ...entry(3, "ready"), auditStatus: 2, allowRebuild: true }]);
  await assert.rejects(handoffEpisode(root, input), /allowRebuild=true/);
  assert.equal((await episodeRecords(journal)).get(input.feedId)?.stage, "ready");
  await appendEntries(journal, [{ ...entry(3, "ready"), auditStatus: 1 }]);
  await handoffEpisode(root, { ...input, allowRebuild: false });
  assert.equal((await episodeRecords(journal)).get(input.feedId)?.allowRebuild, false);
});

test("only an explicitly confirmed rebuild can reuse a failed upload batch", async (t) => {
  const { root, journal, ready } = await fixture(t);
  const { input } = await ready(1);
  await ready(3);
  await appendEntries(
    journal,
    [1, 3].map((n) => ({
      ...entry(n, "upload_failed"),
      allowRebuild: false,
      batchId: "test",
      auditStatus: 2,
    })),
  );
  await assert.rejects(handoffEpisode(root, input, true), /allowRebuild=true/);
  assert.equal(
    (await handoffEpisode(root, { ...input, allowRebuild: true }, true)).batch.ready,
    true,
  );
  assert.ok([...(await episodeRecords(journal)).values()].every((e) => e.allowRebuild === true));
});

test("plans and historical comparisons stay attached to one accepted video and never enqueue it", async (t) => {
  const { root, dir, journal, ready } = await fixture(t);
  const { input, video } = await ready(3);
  const old = { ...entry(3, "ready"), editPlan: "另一版", editPlanSha: "c".repeat(64) };
  await appendEntries(journal, [old]);
  const evidence = join(dir, "edit-evidence.jsonl");
  await writeFile(
    evidence,
    [
      "malformed",
      JSON.stringify({ feedId: old.feedId, sha: "b".repeat(64), summary: "忽略旧版" }),
    ].join("\n"),
  );
  const episode = async () => (await listEpisodeHistory(root))[0]!.episodes[0]!;
  assert.equal((await episode()).editPlan, undefined);
  assert.equal((await episode()).editEvidence, undefined);
  await assert.rejects(handoffEpisode(root, input), /修改方案/);
  await writeFile(evidence, JSON.stringify({ feedId: old.feedId, sha, summary: "比对时长 31 秒" }));
  assert.equal((await episode()).editEvidence, "比对时长 31 秒");
  const status = await episodeStatus(dir, (await episodeRecords(journal)).get(old.feedId));
  assert.ok("editEvidence" in status && status.editEvidence === "比对时长 31 秒");
  const editPlan = "删去片尾重复的 2 秒";
  await assert.rejects(recordEditPlan(root, { ...input, editPlan: "   " }));
  await assert.rejects(recordEditPlan(root, { ...input, sha: "a".repeat(64), editPlan }), /不一致/);
  await assert.rejects(recordEditPlan(root, { ...input, position: 2, editPlan }), /不一致/);
  assert.equal((await recordEditPlan(root, { ...input, editPlan })).stage, "ready");
  assert.equal((await episode()).editPlan, editPlan);
  assert.equal((await episode()).editEvidence, undefined);
  assert.equal(queuedBatch((await episodeRecords(journal)).values()).length, 0);
  await handoffEpisode(root, input);
  const current = (await episodeRecords(journal)).get(old.feedId)!;
  assert.equal(current.editPlan, editPlan);
  await appendEntries(journal, [{ ...current, stage: "approved", newId: "601" }]);
  await recordEditPlan(root, { ...input, editPlan: "补充时间 31–33 秒" });
  assert.equal((await episode()).stage, "approved");
  assert.equal((await episode()).newId, "601");
  await writeFile(video, "modified");
  await assert.rejects(recordEditPlan(root, { ...input, editPlan }), /成片已变更/);
  assert.equal((await episode()).editPlan, "补充时间 31–33 秒");
});

test("a damaged rebuild checkpoint blocks this job but still allows inspection of independent dramas", async (t) => {
  const { root, dir, ready } = await fixture(t);
  const { input } = await ready(1);
  await handoffEpisode(root, input);
  const second = join(root, accountKey, uid, "556");
  await mkdir(second, { recursive: true });
  await appendEntries(join(second, "history.jsonl"), [entry(1, "pending_upload")]);
  await writeFile(join(dir, "rebuild.jsonl"), "{partial");
  const rows = await listEpisodeHistory(root);
  assert.equal(rows.length, 2);
  const blocked = rows.find((r) => r.topic === topic);
  assert.equal(blocked?.batch.ready, false);
  assert.match(blocked!.batch.hold!, /重建记录无法读取/);
  const sent: unknown[] = [];
  await processRepairQueue(
    root,
    async (command) => {
      sent.push(command.topic);
    },
    () => false,
  );
  assert.deepEqual(sent, ["556"]);
});

test("automatic plans reflect actual kept ranges, speed and rendered duration", () => {
  assert.match(
    renderedPlan("all", { speed: 1, keptSeconds: 40, durationSeconds: 40 }),
    /保留整集.*保持原速/,
  );
  assert.match(
    renderedPlan(
      [
        [0, 10.05],
        [12, 17.25],
      ],
      { speed: 0.5, keptSeconds: 15.3, durationSeconds: 30.6 },
    ),
    /0–10\.05.*12–17\.25.*15\.3.*0\.5 倍速.*30\.6 秒/,
  );
});

test("all unfinished and failed states block the whole drama even when another episode is handed off", async (t) => {
  const { root, journal } = await fixture(t);
  let calls = 0;
  for (const state of [
    "queued",
    "downloaded",
    "ready",
    "upload_failed",
    "rejected",
    "sending",
    "replacing",
  ] as const) {
    await appendEntries(journal, [entry(2, state), entry(3, "pending_upload")]);
    await processRepairQueue(
      root,
      async () => {
        calls++;
      },
      () => false,
    );
    assert.equal(calls, 0, state);
    assert.deepEqual((await listEpisodeHistory(root))[0]!.batch.waiting, [2]);
  }
  await appendEntries(journal, [{ ...entry(2, "downloaded"), note: "下载失败" }]);
  const another = join(root, accountKey, uid, "556");
  await mkdir(another);
  await appendEntries(join(another, "history.jsonl"), [entry(3, "pending_upload")]);
  const topics: unknown[] = [];
  await processRepairQueue(
    root,
    async (request) => {
      topics.push(request.topic);
    },
    () => false,
  );
  assert.deepEqual(topics, ["556"]);
});

test("handoff is durable, reports missing episodes, runs once in episode order and retries the batch once", async (t) => {
  const { root, journal, ready } = await fixture(t);
  const second = await ready(2),
    third = await ready(3);
  await appendEntries(journal, [entry(2, "downloaded")]);
  const first = await handoffEpisode(root, third.input);
  assert.deepEqual(first.batch, { total: 2, handedOff: 1, waiting: [2], ready: false });
  let calls = 0;
  const run = async (request: Record<string, unknown>) => {
    calls++;
    assert.equal(request.action, "upload");
    assert.deepEqual(
      request.batch,
      [2, 3].map((position) => ({
        feedId: String(1000 + position),
        position,
        sha,
        declaration: 1,
      })),
    );
    throw Object.assign(Error("页面上传失败"), { dramaAuditReason: "与站内已有短剧重复，全剧不予分发。" });
  };
  await processRepairQueue(root, run, () => false);
  assert.equal(calls, 0);
  await ready(2);
  const final = await handoffEpisode(root, second.input);
  assert.equal(final.batch.ready, true);
  await processRepairQueue(root, run, () => false);
  assert.equal(calls, 1);
  const failed = [...(await episodeRecords(journal)).values()];
  assert.ok(failed.every(ep => ep.dramaAuditReason === "与站内已有短剧重复，全剧不予分发。"));
  assert.equal((await listEpisodeHistory(root))[0]?.dramaAuditReason, "与站内已有短剧重复，全剧不予分发。");
  assert.ok(
    failed.every(
      (e) => e.stage === "upload_failed" && e.batchId && e.batchId === failed[0]!.batchId,
    ),
  );
  await processRepairQueue(root, run, () => false);
  assert.equal(calls, 1);
  assert.equal((await handoffEpisode(root, second.input, true)).batch.ready, true);
  await processRepairQueue(
    root,
    async () => {
      calls++;
      await appendEntries(journal, [entry(2, "sending"), entry(3, "sending")]);
      throw Error("回执断开");
    },
    () => false,
  );
  await processRepairQueue(root, run, () => false);
  assert.equal(calls, 2);
  assert.ok([...(await episodeRecords(journal)).values()].every((e) => e.stage === "sending"));
});

test("a missing episode, a stale ID, new platform rejection or damaged last file aborts before file selection", async (t) => {
  const { root, dir, journal, ready } = await fixture(t);
  const second = await ready(2),
    third = await ready(3);
  await handoffEpisode(root, second.input);
  await handoffEpisode(root, third.input);
  const records = await episodeRecords(journal);
  const batch = queuedBatch(records.values());
  assert.equal(verifyBatch(d, records, batch).length, 2);
  assert.throws(() => checkBatch(records, batch.slice(1)), /全部交接/);
  const stale = new Map(records);
  stale.set("1002", { ...entry(2, "pending_upload"), position: 1 });
  assert.throws(() => verifyBatch(d, stale, queuedBatch(stale.values())), /集的名称/);
  const missing = new Map(records);
  missing.delete("1002");
  assert.throws(() => verifyBatch(d, missing, queuedBatch(missing.values())), /第 2 集未加入/);
  assert.throws(
    () =>
      verifyBatch(
        { ...d, sources: d.sources.map((ep) => ({ ...ep, reason: "新拒因" })) },
        records,
        batch,
      ),
    /第 1 集未加入/,
  );
  await writeFile(third.video, "modified");
  let opened = 0;
  await assert.rejects(
    uploadDramaBatch({
      dir,
      journal,
      uid,
      batch,
      drama: d,
      timeoutMs: 2000,
      verifyAccount: async () => {},
      readLive: async () => d,
      openPage: async () => {
        opened++;
        throw Error("不应出现上传页");
      },
      retain: () => {},
    }),
    /第 3 集验收副本/,
  );
  assert.equal(opened, 0);
});

test("already accepted episodes are never sent again and a prior gap insertion is accounted for by ID", () => {
  const previous = { ...entry(2, "replaced"), newId: "2002", insertedAt: 1 };
  const pending = entry(3, "pending_upload");
  const rows = new Map([
    [previous.feedId, previous],
    [pending.feedId, pending],
  ]);
  assert.deepEqual(
    queuedBatch(rows.values()).map((r) => r.feedId),
    ["1003"],
  );
  assert.deepEqual(expectedOrder(pending, rows), ["1001", "2002", "1003"]);
});

test("unordered publish IDs are reconciled within one submitted set and never across batches", () => {
  const time = Date.now();
  const a = { ...entry(2, "accepted"), time, newId: "2003" };
  const b = { ...entry(3, "accepted"), time, newId: "2002" };
  const rows = new Map([
    [a.feedId, a],
    [b.feedId, b],
  ]);
  const work = (position: number, feedId: string) => ({
    feedId,
    desc: episodeFileName(title, position).slice(0, -4),
    publishTime: time - 1100,
  });
  const x = work(2, "2002"),
    y = work(3, "2003");
  const aligned = matchReturnedBatch(rows, time, [work(2, "9999"), y, x]);
  assert.deepEqual(
    aligned.map((e) => [e.position, e.feedId, e.newId, e.matchedReceipt]),
    [
      [2, "1002", "2002", "2002"],
      [3, "1003", "2003", "2003"],
    ],
  );
  assert.equal(aligned[0]?.editPlan, a.editPlan);
  assert.equal(a.newId, "2003");
  assert.deepEqual(matchReturnedBatch(new Map(aligned.map((e) => [e.feedId, e])), time, []), []);
  assert.throws(() => matchReturnedBatch(rows, time, [work(2, "9999"), y]), /全部回执/);
  assert.throws(() => matchReturnedBatch(rows, time, [x, x]), /全部回执/);
  assert.throws(() => matchReturnedBatch(rows, time, [x, work(2, "2003")]), /不一致/);
  assert.throws(() => matchReturnedBatch(rows, time, [x, { ...y, title: x.desc }]), /不一致/);
  assert.throws(
    () => matchReturnedBatch(rows, time, [x, { ...y, publishTime: time - 31000 }]),
    /不一致/,
  );
  assert.throws(
    () => matchReturnedBatch(rows, time, [x, { ...y, publishTime: time + 121000 }]),
    /不一致/,
  );
  rows.set(b.feedId, { ...b, newId: a.feedId });
  assert.throws(() => matchReturnedBatch(rows, time, [x, y]), /冲突/);
  rows.set(b.feedId, { ...b, stage: "approved" as const });
  assert.deepEqual(matchReturnedBatch(rows, time, [x, y]), []);
  rows.set(b.feedId, { ...b, time: time + 1 });
  assert.deepEqual(matchReturnedBatch(rows, time, [x, y]), []);
});

test("MCP repair receipt confirmation rechecks the browser and never publishes a second time", async t => {
  const { dir, journal } = await fixture(t);
  const time = Date.now();
  await appendEntries(journal, [{ ...entry(2, "sending"), time }]);
  const hit = { feedId: "2002", desc: episodeFileName(title, 2).slice(0, -4), publishTime: time + 400 };
  const feeds = [hit];
  const page = {
    url: () => "https://mcn.pinduoduo.com/home/creator/manage?uid=" + uid,
    evaluate: async () => ({ body: { success: true, result: { total: feeds.length, feeds } } }),
  } as unknown as import("playwright").Page;
  const read = (revision?: string) => inspectRepairReceipts(page, uid, topic, dir, journal,
    async () => {}, revision ? { time, revision } : undefined);
  const revision = (await read()).batches?.[0]?.revision;
  assert.ok(revision);
  feeds.push({ ...hit, feedId: "2003" });
  await assert.rejects(read(revision), /停止确认/);
  assert.equal((await episodeRecords(journal)).get("1002")?.stage, "sending");
  feeds.pop();
  assert.equal((await read(revision)).stage, "accepted");
  assert.equal((await episodeRecords(journal)).get("1002")?.newId, "2002");
  await assert.rejects(read(revision), /停止确认/);
});

test("only a complete unique set of new works can reconcile a lost receipt, regardless of return order", () => {
  const time = Date.now();
  const sending = [2, 3].map((n) => ({ ...entry(n, "sending"), time }));
  const records = new Map(sending.map((e) => [e.feedId, e]));
  const works = [3, 2].map((position) => ({
    feedId: "200" + position,
    desc: episodeFileName(title, position).slice(0, -4),
    publishTime: time + 500,
  }));
  const old = { ...works[0]!, feedId: "88", publishTime: time - 3600_000 };
  assert.deepEqual(
    matchPublishedBatch(records, time, [old, ...works]).map((r) => [r.position, r.newId, r.stage]),
    [
      [2, "2002", "accepted"],
      [3, "2003", "accepted"],
    ],
  );
  for (const bad of [
    [works[0]!],
    [old, works[1]!],
    [...works, { ...works[0]!, feedId: "222" }],
    [{ ...works[0]!, feedId: "1001" }, works[1]!],
    [{ ...works[0]!, desc: "其他剧 - 第3集" }, works[1]!],
    [{ ...works[0]!, feedId: "2002" }, works[1]!],
  ]) {
    assert.throws(() => matchPublishedBatch(records, time, bad), /禁止重复补传/);
  }
  assert.ok([...records.values()].every((row) => row.stage === "sending"));
});

test("an interrupted batch is checked once by read-only recovery, never re-uploaded", async (t) => {
  const { journal, root } = await fixture(t);
  const time = Date.now() - 300_000;
  const rows = [2, 3].map((position) => ({ ...entry(position, "sending"), time, updatedAt: time }));
  await writeFile(journal, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const requests: unknown[] = [];
  const recover = async (command: unknown) => {
    requests.push(command);
    throw Error("未匹配全部作品");
  };
  await processRepairQueue(root, recover, () => false);
  await processRepairQueue(root, recover, () => false);
  assert.deepEqual(requests, [{ accountKey, uid, topic, action: "reconcile", time }]);
  assert.ok(
    [...(await episodeRecords(journal)).values()].every((ep) => ep.stage === "sending" && ep.note),
  );
});

test("accepted edits automatically hand off and upload together without uploading them again", async (t) => {
  const { root, journal, ready } = await fixture(t);
  await ready(2);
  await appendEntries(journal, [entry(3, "downloaded")]);
  const calls: string[] = [];
  const run = async (request: Record<string, unknown> & { action: string }) => {
    calls.push(request.action);
    assert.deepEqual(
      (request.batch as { position: number }[]).map((ep) => ep.position),
      [2, 3],
    );
    const rows = [...(await episodeRecords(journal)).values()];
    assert.ok(rows.every((ep) => ep.stage === "pending_upload" && ep.declaration === 1));
    await appendEntries(
      journal,
      rows.map((ep) => ({ ...ep, stage: "accepted", newId: String(2000 + ep.position) })),
    );
  };
  await processRepairQueue(root, run, () => false);
  assert.deepEqual(
    calls,
    [],
    "wait for the entire drama instead of uploading the first finished edit",
  );
  assert.equal((await episodeRecords(journal)).get("1002")?.stage, "pending_upload");
  await ready(3);
  await processRepairQueue(root, run, () => false);
  await processRepairQueue(root, run, () => false);
  assert.deepEqual(calls, ["upload"]);
});

test("automatic replacement waits for every edit, agrees to current protocols and then monitors the drama", async (t) => {
  const { root, journal } = await fixture(t);
  const first = { ...entry(2, "approved"), newId: "2002" };
  const second = { ...entry(3, "review"), newId: "2003" };
  await appendEntries(journal, [first, second]);
  const calls: string[] = [];
  const run = async (request: Record<string, unknown> & { action: string }) => {
    calls.push(request.action);
    if (request.action === "review_bindings") {
      assert.deepEqual(request.members, [
        { feedId: "1002", position: 2, newId: "2002" },
        { feedId: "1003", position: 3, newId: "2003" },
      ]);
      return { protocol: { version: "current", ids: [1, 2] }, order: ["1001", "2002", "2003"] };
    }
    if (request.action === "replace_batch") {
      assert.equal(request.agreed, true);
      assert.equal(request.version, "current");
      assert.deepEqual(request.order, ["1001", "2002", "2003"]);
      await appendEntries(
        journal,
        [...(await episodeRecords(journal)).values()].map((ep) => ({ ...ep, stage: "replaced" })),
      );
    } else if (request.action === "review_drama") {
      await appendEntries(
        journal,
        [...(await episodeRecords(journal)).values()].map((ep) => ({
          ...ep,
          dramaAuditStatus: 3,
          dramaAuditTopic: topic,
          dramaAuditCheckedAt: Date.now(),
        })),
      );
    }
  };
  await processRepairQueue(root, run, () => false);
  assert.deepEqual(calls, []);
  await appendEntries(journal, [{ ...second, stage: "approved" }]);
  await processRepairQueue(root, run, () => false);
  assert.deepEqual(calls, ["review_bindings", "replace_batch", "review_drama"]);
  await processRepairQueue(root, run, () => false);
  assert.equal(calls.length, 3);
  const [drama] = await listEpisodeHistory(root);
  assert.equal(drama?.dramaAuditStatus, 3);
  assert.equal(drama?.dramaAuditTopic, topic);
  await appendEntries(
    journal,
    [...(await episodeRecords(journal)).values()].map((ep) => ({ ...ep, dramaAuditCheckedAt: 1 })),
  );
  await processRepairQueue(root, run, () => false);
  assert.equal(calls.at(-1), "review_drama");
  assert.equal(calls.length, 4);
});

test("an uncertain automatic replacement is never replayed", async (t) => {
  const { root, journal } = await fixture(t);
  await appendEntries(journal, [{ ...entry(2, "approved"), newId: "2002" }]);
  const calls: string[] = [];
  const run = async (request: Record<string, unknown> & { action: string }) => {
    calls.push(request.action);
    if (request.action === "review_bindings")
      return { protocol: { version: "v1", ids: [1, 2] }, order: ["1001", "2002", "1003"] };
    await appendEntries(
      journal,
      [...(await episodeRecords(journal)).values()].map((ep) => ({ ...ep, stage: "replacing" })),
    );
    throw Error("lost response");
  };
  await processRepairQueue(root, run, () => false);
  await processRepairQueue(root, run, () => false);
  assert.deepEqual(calls, ["review_bindings", "replace_batch"]);
  assert.equal((await episodeRecords(journal)).get("1002")?.stage, "replacing");
});

test("history and uploads follow original creation order even after new edits and audit updates", async (t) => {
  const { root, journal, dir } = await fixture(t);
  const secondDir = join(dir, "..", "556");
  await mkdir(secondDir, { recursive: true });
  await appendEntries(journal, [{ ...entry(2, "pending_upload"), time: 100 }]);
  await appendEntries(join(secondDir, "history.jsonl"), [
    { ...entry(3, "pending_upload"), time: 200 },
  ]);
  await appendEntries(journal, [
    { ...entry(2, "pending_upload"), time: 999999, note: "updated after the newer task" },
  ]);
  let rows = await listEpisodeHistory(root);
  assert.deepEqual(
    rows.map((row) => [row.topic, row.createdAt]),
    [
      [topic, 100],
      ["556", 200],
    ],
  );
  const commands: unknown[] = [];
  await processRepairQueue(
    root,
    async (request) => {
      commands.push(request.topic);
    },
    () => false,
  );
  assert.deepEqual(commands, [topic, "556"]);
  const records = await episodeRecords(journal);
  await appendEntries(
    journal,
    [...records.values()].map((ep) => ({ ...ep, time: 9999999, dramaAuditCheckedAt: Date.now() })),
  );
  rows = await listEpisodeHistory(root);
  assert.deepEqual(
    rows.map((row) => row.topic),
    [topic, "556"],
  );
  assert.equal(rows[0]?.createdAt, 100);
});

test("automatic retry retains backoff while accepting a new version resets it", async t => {
  const { root, journal, ready } = await fixture(t);
  const first = await ready(1);
  await appendEntries(journal, [{ ...entry(1, "upload_failed"), declaration: 1,
    recoveryAttempts: 3, recoveryCheckedAt: 123, recoveryState: "waiting" }]);
  await handoffEpisode(root, first.input, true);
  let saved = (await episodeRecords(journal)).get("1001")!;
  assert.equal(saved.recoveryAttempts, 3);
  assert.equal(saved.recoveryCheckedAt, 123);
  await appendEntries(journal, [{ ...saved, stage: "ready", editPlan: "保留已复看的本版方案", editPlanSha: sha }]);
  await handoffEpisode(root, first.input);
  saved = (await episodeRecords(journal)).get("1001")!;
  assert.equal(saved.recoveryAttempts, 0);
  assert.equal(saved.recoveryCheckedAt, undefined);
});

test("an approved unbound episode still recovers its missing position when a transient read overwrote the note", async t => {
  const { root, journal } = await fixture(t);
  await appendEntries(journal, [{ ...entry(2, "approved"), newId: "2002",
    note: "读取作品第 3 页失败：系统异常（平台码 40002）", recoveryCheckedAt: 1,
    automationCheckedAt: Date.now(),
  }]);
  const calls: string[] = [];
  await processRepairQueue(root, async ({ action }) => { calls.push(action); }, () => false);
  assert.deepEqual(calls, ["recover_task"]);
});


test("login expiry pauses an account without marking queued videos as upload failures", async t => {
  const { root, journal } = await fixture(t);
  await appendEntries(journal, [entry(1, "pending_upload")]);
  const second = join(root, accountKey, uid, "556");
  const otherAccount = "b".repeat(64);
  const other = join(root, otherAccount, uid, "557");
  for (const dir of [second, other]) {
    await mkdir(dir, { recursive: true });
    await appendEntries(join(dir, "history.jsonl"), [entry(1, "pending_upload")]);
  }
  const seen: string[] = [];
  await processRepairQueue(root, async command => {
    seen.push(String(command.accountKey));
    if (command.accountKey === accountKey) throw new PinduoduoLoginRequiredError();
  }, () => false);
  assert.equal(seen.filter(key => key === accountKey).length, 1);
  assert.ok(seen.includes(otherAccount));
  assert.equal((await episodeRecords(journal)).get("1001")?.stage, "pending_upload");
  assert.equal((await episodeRecords(join(second, "history.jsonl"))).get("1001")?.stage, "pending_upload");
  seen.length = 0;
  await processRepairQueue(root, async command => { seen.push(String(command.accountKey)); }, () => false, key => key !== accountKey);
  assert.deepEqual(seen, [otherAccount]);
});


test("pending binding recovery runs without failed episodes and cannot enter another upload", async t => {
  const { root, dir, journal } = await fixture(t);
  await appendEntries(journal, [{ ...entry(1, "pending_upload"), recoveryCheckedAt: Date.now() - 120000, recoveryAttempts: 100 }]);
  await saveRebuild(dir, { uid, topic, title, count: 3, batchKey: "c".repeat(64), folder: "full-test",
    manifest: "d".repeat(64), phase: "publishing", publishedIds: [], newTopic: "777",
    pendingCount: 3, pendingIds: ["21", "22", "23"], updatedAt: 1 });
  const calls: string[] = [];
  await processRepairQueue(root, async command => { calls.push(command.action); }, () => false);
  await processRepairQueue(root, async command => { calls.push(command.action); }, () => false);
  assert.deepEqual(calls, ["recover_task"]);
  assert.equal((await episodeRecords(journal)).get("1001")?.stage, "pending_upload");
});

test("a delayed binding keeps its receipts and lets the next drama upload instead of marking a failure", async t => {
  const { root, dir, journal } = await fixture(t);
  await appendEntries(journal, [entry(1, "pending_upload")]);
  const second = join(root, accountKey, uid, "556");
  await mkdir(second, { recursive: true });
  await appendEntries(join(second, "history.jsonl"), [entry(1, "pending_upload")]);
  const calls: string[] = [];
  await processRepairQueue(root, async command => {
    if (command.action !== "upload") return;
    calls.push(String(command.topic));
    if (command.topic === topic) {
      await saveRebuild(dir, { uid, topic, title, count: 3, batchKey: "c".repeat(64), folder: "full-test",
        manifest: "d".repeat(64), phase: "publishing", publishedIds: [], newTopic: "777",
        pendingCount: 3, pendingIds: ["21", "22", "23"], updatedAt: 1 });
      throw new PinduoduoBindingPending("发布回执已保留，等待核对绑定");
    }
  }, () => false);
  assert.deepEqual(calls, [topic, "556"]);
  const saved = (await episodeRecords(journal)).get("1001")!;
  assert.equal(saved.stage, "pending_upload");
  assert.equal(saved.recoveryState, "waiting");
});

test("confirmed content rejection pauses automation instead of retrying the rejected version", async t => {
  const { root, journal } = await fixture(t);
  await appendEntries(journal, [{ ...entry(1, "upload_failed"), recoveryState: "editing", recoveryCheckedAt: 1 }]);
  await processRepairQueue(root, async () => assert.fail("must wait for a new accepted edit"), () => false);
});
