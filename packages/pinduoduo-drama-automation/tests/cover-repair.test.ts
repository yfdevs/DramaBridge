import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium, type Page } from "playwright";
import sharp from "sharp";
import { coverAuditIssue, detailAuditAlerts } from "../src/repair/audit-alerts.js";
import { coverSaveTarget, coverUploadReceipt, openCoverEditor } from "../src/repair/cover-editor.js";
import { repairDramaCover } from "../src/repair/cover-repair.js";
import { appendEntries, episodeRecords, handoffEpisode, listEpisodeHistory, processRepairQueue, type Entry } from "../src/repair/episode-journal.js";
import { digest } from "../src/repair/episode-media.js";

const title = "一纸授权看清人心", uid = "123", topic = "555", accountKey = "a".repeat(64);
const oldCover = "https://uimg.pddugc.com/old.jpg", newCover = "https://pfs01.pinduoduo.com/gaia-content-img/new.jpg";
const issue = "短剧审核未通过，请修改：1.标题与封面/内容无关。2.封面与标题/内容无关。";
const detail = { topic_id: topic, topic_title: title, topic_cover: oldCover, status: 1,
  feeds_count: 2, creator_type: 1, topic_apply: {}, order: ["11", "12"],
  feed_list: ["11", "12"].map((feed_id, i) => ({ feed_id, desc: `${title}-第${i + 1}集`, status: 1, publish_time: 1 })) };
const body = { anchor_uid: uid, topic_id: topic, title, cover: newCover, feed_ids: detail.order,
  creator_type: 1, topic_apply: {}, protocol_ver: "v1", video_protocol_ids: [1, 2] };
const entry: Entry = { title, feedId: "10", position: 1, order: ["10", "12"],
  stage: "replaced", newId: "11", time: 1, coverIssue: issue };
test("cover alerts are independent of video audit; captions and non-cover failures cannot trigger generation", () => {
  assert.deepEqual(detailAuditAlerts({ reject_tips: { message: issue }, feed_list: [{ reject_tip: "封面问题" }], summary: "封面违规" }), [issue]);
  assert.deepEqual(detailAuditAlerts({ tip_title: "审核提示", tips: issue, summary: "剧情简介" }), ["审核提示", issue]);
  assert.equal(coverAuditIssue([issue]), issue);
  assert.equal(coverAuditIssue(["与站内已有短剧重复，全剧不予分发。", "请上传短剧封面"]), undefined);
});
test("cover save preserves exact topic, creator, untouched videos, title and protocols", () => {
  assert.equal(coverSaveTarget(body, uid, detail, { version: "v1", ids: [1, 2] }), newCover);
  for (const cover of ["https://uimg.pddugc.com/new.jpg", "http://uimg.pddugc.com/new.jpg",
    "https://commimg.pddpic.com/garner-api/new.jpg", "http://commimg.pddpic.com/garner-api/new.jpg", newCover])
    assert.equal(coverSaveTarget({ ...body, cover }, uid, detail, { version: "v1", ids: [1, 2] }), cover);
  for (const wrong of [{ ...body, anchor_uid: "999" }, { ...body, topic_id: "999" },
    { ...body, feed_ids: ["12", "11"] }, { ...body, title: "新标题" }, { ...body, topic_apply: { changed: true } },
    { ...body, cover: "https://example.com/new.jpg" }, { ...body, cover: oldCover }, { ...body, protocol_ver: "stale" },
    ...["https://pddpic.com.evil.example/new.jpg", "https://fakepddpic.com/new.jpg",
      "https://fakepddugc.com/new.jpg", "https://user:password@commimg.pddpic.com/new.jpg",
      "https://commimg.pddpic.com:8443/new.jpg", "ftp://commimg.pddpic.com/new.jpg",
      "blob:https://mcn.pinduoduo.com/preview"].map(cover => ({ ...body, cover }))])
    assert.throws(() => coverSaveTarget(wrong, uid, detail, { version: "v1", ids: [1, 2] }));
  assert.equal(coverUploadReceipt({ url: newCover, width: 900, height: 1200 }), newCover);
  assert.equal(coverSaveTarget(body, uid, detail, { version: "v1", ids: [1, 2] }, newCover), newCover);
  assert.throws(() => coverSaveTarget(body, uid, detail, { version: "v1", ids: [1, 2] }, "https://pfs01.pinduoduo.com/another.jpg"), /本次平台上传回执不一致/);
  for (const raw of [{ success: false, url: newCover }, { url: "blob:https://mcn.pinduoduo.com/local" },
    { url: "https://pfs01.pinduoduo.com.evil.example/new.jpg" }, { result: { url: newCover } }])
    assert.throws(() => coverUploadReceipt(raw));
});
test("cover-only failures are processed automatically without enqueuing completed videos again", async t => {
  const root = await mkdtemp(join(tmpdir(), "pdd-cover-queue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, accountKey, uid, topic), journal = join(dir, "history.jsonl");
  await mkdir(dir, { recursive: true });
  await appendEntries(journal, [{ ...entry, coverIssue: undefined, dramaAuditReason: "最近一次短剧内容更新审核失败", dramaAuditCheckedAt: Date.now() }]);
  const calls: string[] = [];
  await processRepairQueue(root, async ({ action }) => {
    calls.push(action);
    if (action === "inspect_cover") await appendEntries(journal, [{ ...entry, coverCheckedAt: Date.now(), dramaAuditCheckedAt: Date.now() }]);
    if (action === "repair_cover") await appendEntries(journal, [{ ...entry, coverCheckedAt: Date.now(), dramaAuditCheckedAt: Date.now(),
      coverRepair: { topic, stage: "saved", originalCover: oldCover, targetCover: newCover,
        file: "new.jpg", sha: "b".repeat(64), order: detail.order, updatedAt: Date.now() } }]);
  }, () => false);
  assert.deepEqual(calls, ["inspect_cover", "repair_cover"]);
});
const refusal = "短剧名称不符合要求，请修改名字后重新提报";
test("recover a title refusal hidden by legacy polling, skip only that drama and isolate other attempts", async t => {
  const root = await mkdtemp(join(tmpdir(), "pdd-title-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, accountKey, uid, topic), journal = join(dir, "history.jsonl");
  await mkdir(dir, { recursive: true });
  const saving: Entry = { ...entry, stage: "pending_upload", newId: undefined,
    dramaAuditReason: "1.标题与封面/内容无关。2.封面与标题/内容无关。",
    coverRepair: { topic, stage: "saving", originalCover: oldCover, targetCover: newCover,
      file: "new.jpg", sha: "b".repeat(64), order: detail.order, updatedAt: 1 } };
  const waiting = { ...saving, coverNote: "尚未确认封面保存回执，平台详情仍显示旧封面，后台继续核对。" };
  await appendEntries(journal, [{ ...saving, coverNote: "封面修复未完成：" + refusal }, waiting, waiting]);
  const restored = (await listEpisodeHistory(root))[0]!;
  assert.equal(restored.coverRepair?.stage, "title_rejected");
  assert.equal(restored.coverRepair?.rejection, refusal);
  assert.match(restored.coverNote!, /剧名需修改/);
  assert.equal(restored.episodes[0]?.stage, "pending_upload");
  assert.equal(restored.batch.ready, false);
  assert.match(restored.batch.hold!, /剧名需修改/);
  await assert.rejects(handoffEpisode(root, { accountKey, uid, topic, feedId: entry.feedId,
    position: 1, sha: "b".repeat(64), declaration: 1 }), /剧名需修改/);
  const other = join(root, accountKey, uid, "556");
  await mkdir(other, {recursive:true});
  await appendEntries(join(other, "history.jsonl"), [{ ...entry, dramaAuditCheckedAt: Date.now() }]);
  const calls: unknown[] = [];
  await processRepairQueue(root, async command => { calls.push([command.topic, command.action]); }, () => false);
  assert.deepEqual(calls, [["556","repair_cover"]]);
  await appendEntries(journal, [{ ...waiting, coverRepair: { ...saving.coverRepair!, targetCover: newCover+"2" } }]);
  assert.equal((await episodeRecords(journal)).get(entry.feedId)?.coverRepair?.stage, "saving");
  await appendEntries(journal, [{ ...saving, coverNote: refusal, coverRepair: { ...saving.coverRepair!, saveAcceptedAt: 123 } }]);
  assert.equal((await episodeRecords(journal)).get(entry.feedId)?.coverRepair?.stage, "saving");
});
for (const mode of ["first", "resume", "renew", "title"]) test(mode === "title"
  ? "an explicit platform title refusal blocks cover polling and regeneration"
  : mode === "renew"
  ? "a saved cover rejected again can be renewed once for the specified version"
  : mode === "resume"
  ? "a previously blocked platform cover URL resumes the generated file without another AI request"
  : "native detail banner, AI cover output and one guarded save form a durable repair", { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pdd-cover-save-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = join(root, "history.jsonl"), file = join(root, "cover.jpg");
  await appendEntries(journal, [entry]);
  await writeFile(file, await sharp({ create: { width: 900, height: 1200, channels: 3, background: "red" } }).jpeg().toBuffer());
  const sha = await digest(file), browser = await chromium.launch({ channel: "chromium", headless: true });
  const resuming = mode === "resume", expectedSha = mode === "renew" ? "c".repeat(64) : undefined;
  const banner = expectedSha ? "短剧审核未通过，请修改：封面涉及违规信息" : issue;
  if (expectedSha) await appendEntries(journal, [{ ...entry, coverRepair: {
    topic, stage: "saved", originalCover: "previous", observedCover: oldCover, targetCover: "receipt",
    file: "previous.jpg", sha: expectedSha, order: detail.order, updatedAt: 1,
  } }]);
  if (resuming) await appendEntries(journal, [{ ...entry,
    coverNote: "封面上传地址不是平台图片地址，已阻止保存",
    coverRepair: { topic, stage: "generated", originalCover: oldCover, file, sha,
      order: detail.order, updatedAt: 1 },
  }]);
  t.after(() => browser.close());
  const page = await browser.newPage();
  let cover = oldCover, submissions = 0, generated = 0, detailReads = 0;
  await page.route(url => ["https://mcn.pinduoduo.com", "https://file.pinduoduo.com"].includes(url.origin), async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/v3/store_image") return route.fulfill({
      headers: { "access-control-allow-origin": "https://mcn.pinduoduo.com" },
      json: { url: newCover, width: 900, height: 1200 },
    });
    if (path === "/mms/gaia/topic/query/detail") {
      detailReads++;
      return route.fulfill({ json: { success: true, result: { ...detail, topic_cover: cover } } });
    }
    if (path === "/mms/backbone/mcn/video/signed_contract/query") return route.fulfill({ json: { success: true, result: { shortPlayActivityVer: { version: "v1" } } } });
    if (path === "/api/cafe/video_protocol/query") return route.fulfill({ json: { success: true, result: { map: {
      "10001": { protocolId: 1, protocolName: "规则", contentUrl: "https://example.com/1" },
      "10002": { protocolId: 2, protocolName: "承诺", contentUrl: "https://example.com/2" },
    } } } });
    if (path === "/mms/gaia/topic/edit") {
      submissions++;
      assert.deepEqual(route.request().postDataJSON(), body);
      assert.equal((await episodeRecords(journal)).get(entry.feedId)?.coverRepair?.stage, "saving");
      if (mode === "title") return route.fulfill({json:{success:false,error_msg:refusal}});
      cover = newCover;
      return route.fulfill({ json: { success: true, result: true } });
    }
    return route.fulfill({ contentType: "text/html;charset=utf-8", body: `<input placeholder="请输入短剧标题"><div><span>${title}</span><button id="edit">编辑</button></div><script>
      document.querySelector('#edit').onclick=async()=>{await fetch('/mms/gaia/topic/query/detail',{method:'POST',body:JSON.stringify({topic_id:'${topic}'})});
      document.body.innerHTML='<div role="alert">${banner}</div><input placeholder="请输入短剧的标题" value="${title}"><input type="file" accept=".jpg,.jpeg,.png" data-testid="beast-core-upload-input"><button id="save">保存</button><button>取消</button>';
      document.querySelector('input[type=file]').onchange=async event=>{await fetch('https://file.pinduoduo.com/v3/store_image',{method:'POST',body:'image'});const image=document.createElement('img');image.dataset.retryStatus='success';image.src=URL.createObjectURL(event.target.files[0]);document.body.append(image);const trigger=document.createElement('span');trigger.textContent='更换封面';document.body.append(trigger);};
      document.querySelector('#save').onclick=()=>fetch('/mms/gaia/topic/edit',{method:'POST',body:JSON.stringify(${JSON.stringify(body)})});};</script>` });
  });
  await page.goto("https://mcn.pinduoduo.com/home/creator/shortplayManage?uid=123");
  assert.deepEqual((await openCoverEditor(page, uid, topic, title)).alerts, [banner]);
  if (expectedSha) {
    const args = { page, uid, dir: root, journal, detail, expectedSha, verify: async () => {} };
    await assert.rejects(repairDramaCover({ ...args, detail: { ...detail, tips: "审核中" } }), /审核中/);
    await assert.rejects(repairDramaCover({ ...args, generate: async () => ({ file, sha: expectedSha }) }), /相同/);
  }
  const result = await repairDramaCover({ page, uid, dir: root, journal, detail, expectedSha, verify: async () => {},
    generate: async (name, reason) => { assert.equal(resuming, false); generated++; assert.equal(name, title); assert.equal(reason, banner); return { file, sha }; },
  });
  if (mode === "title") {
    assert.equal(result.stage, "title_rejected");
    const row = (await episodeRecords(journal)).get(entry.feedId)!;
    assert.equal(row.coverRepair?.rejection, refusal);
    assert.ok(row.coverNote?.includes(refusal));
    assert.equal(row.stage, entry.stage);
    const again = await repairDramaCover({ page, uid, dir:root, journal, detail, verify:async()=>{} });
    assert.equal(again.stage, "title_rejected");
    assert.equal(submissions, 1);
    return;
  }
  assert.equal(result.stage, "saved");
  assert.equal(submissions, 1); assert.equal(generated, resuming ? 0 : 1); assert.ok(detailReads >= 3);
  const saved = (await episodeRecords(journal)).get(entry.feedId)!;
  assert.equal(saved.stage, "replaced"); assert.equal(saved.newId, "11");
  assert.equal(saved.coverRepair?.targetCover, newCover);
  assert.equal(saved.coverIssue, undefined);
  if (expectedSha) await assert.rejects(repairDramaCover({ page, uid, dir: root, journal,
    detail: { ...detail, topic_cover: newCover }, expectedSha, verify: async () => {} }), /版本/);
  const reread = await repairDramaCover({ page, uid, dir: root, journal,
    detail: { ...detail, topic_cover: newCover }, verify: async () => {},
    generate: async () => { throw Error("must not regenerate"); },
  });
  assert.equal(reread.stage, "saved"); assert.equal(submissions, 1);
});


test("pending review preserves the submission, reports the actual state and confirms later without saving twice", async t => {
  const root = await mkdtemp(join(tmpdir(), "pdd-cover-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = join(root, "history.jsonl");
  const repair: NonNullable<Entry["coverRepair"]> = { topic, stage: "saving", originalCover: oldCover,
    targetCover: newCover, file: "existing-cover.jpg", sha: "b".repeat(64), order: detail.order,
    saveAcceptedAt: Date.now(), updatedAt: 1 };
  await appendEntries(journal, [{ ...entry, coverRepair: repair }]);
  const args = { page: {} as Page, uid, dir: root, journal, detail: { ...detail, tips: "最近一次短剧内容更新审核中" },
    verify: async () => { throw Error("readback must not submit"); },
    generate: async () => { throw Error("must reuse the existing cover"); } };
  assert.equal((await repairDramaCover(args)).stage, "waiting");
  let saved = (await episodeRecords(journal)).get(entry.feedId)!;
  assert.match(saved.coverNote!, /审核中/);
  assert.equal(saved.coverRepair?.verification, "pending-review");
  assert.equal(saved.coverRepair?.saveAcceptedAt, repair.saveAcceptedAt);
  await repairDramaCover({ ...args, detail });
  saved = (await episodeRecords(journal)).get(entry.feedId)!;
  assert.match(saved.coverNote!, /已接收.*旧封面/);
  await repairDramaCover({ ...args, detail: { ...detail, order: [...detail.order].reverse(), topic_cover: newCover } });
  saved = (await episodeRecords(journal)).get(entry.feedId)!;
  assert.equal(saved.coverRepair?.stage, "saving");
  assert.equal(saved.coverRepair?.verification, "conflict");
  assert.match(saved.coverNote!, /集序/);
  assert.equal((await repairDramaCover({ ...args, detail: { ...detail, topic_cover: newCover } })).stage, "saved");
  saved = (await episodeRecords(journal)).get(entry.feedId)!;
  assert.equal(saved.coverRepair?.stage, "saved");
});

test("pending cover saves keep receiving readback after the old cover rejection disappears", async t => {
  const root = await mkdtemp(join(tmpdir(), "pdd-cover-pending-queue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, accountKey, uid, topic), journal = join(dir, "history.jsonl");
  await mkdir(dir, { recursive: true });
  await appendEntries(journal, [{ ...entry, coverIssue: undefined, dramaAuditCheckedAt: Date.now(),
    coverNote: "平台显示内容更新审核中", coverCheckedAt: Date.now() - 120000,
    coverRepair: { topic, stage: "saving", originalCover: oldCover, targetCover: newCover,
      file: "existing-cover.jpg", sha: "b".repeat(64), order: detail.order, updatedAt: 1 } }]);
  const calls: string[] = [];
  await processRepairQueue(root, async command => { calls.push(command.action); }, () => false);
  assert.deepEqual(calls, ["repair_cover"]);
});
