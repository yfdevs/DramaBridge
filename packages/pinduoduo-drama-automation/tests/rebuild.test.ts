import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import { runEpisodeInBrowser, listEpisodeHistory } from "../src/repair/episode-workflow.js";
import { appendEntry, episodeRecords, type Entry } from "../src/repair/episode-journal.js";
import { digest, episodeFileName } from "../src/repair/episode-media.js";
import { readRebuild, saveRebuild } from "../src/repair/rebuild-log.js";
import { fullDramaFiles, restoreStagedDrama } from "../src/repair/rebuild-media.js";
import { prepareOriginalCover } from "../src/repair/rebuild-cover.js";
import { uploadForm } from "./app/repair-upload-form.js";
import { queueApprovedRebuild } from "../src/repair/rebuild.js";

const title = "海边测试剧",
  uid = "123",
  topic = "7",
  newTopic = "81",
  accountKey = "d".repeat(64);
const order = ["21", "22", "23"];
const newIds = ["501", "502", "503"];
const named = (n: number) => episodeFileName(title, n);

test("rebuild queues approved receipts and fresh edits together only after full validation", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pdd-mixed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = join(dir, "history.jsonl");
  const sources = order.map((feedId, index) => ({ feedId, position: index + 1, unbound: false }));
  const drama = {
    topic_id: topic, topic_title: title, short_play_audit_status: 2,
    catalog: { topic, title, status: 2, count: 3, canDelete: true },
    count: 3, feeds_count: 3, order, sources, unresolved: [], duplicates: [],
  } as Parameters<typeof queueApprovedRebuild>[2];
  const batch = [];
  for (const source of sources) {
    const { position, feedId } = source;
    const file = join(dir, named(position));
    await writeFile(file, feedId);
    const sha = await digest(file);
    const folder = join(dir, feedId, "已验收", sha);
    await mkdir(folder, { recursive: true });
    await copyFile(file, join(folder, named(position)));
    batch.push({ feedId, position, sha, declaration: position === 3 ? 1 : 2 });
    await appendEntry(journal, {
      ...source, sha, title, order, time: Date.now(), allowRebuild: false,
      recoveryState: position === 1 ? "editing" : undefined,
      stage: position === 1 ? "approved" : position === 2 ? "pending_upload" : "ready",
      newId: position === 1 ? "777" : undefined, declaration: position === 3 ? undefined : 2,
      editPlan: "删除片尾", editPlanSha: sha,
    });
  }
  const last = (await episodeRecords(journal)).get("23")!;
  await appendEntry(journal, { ...last, stage: "review", newId: "888" });
  await assert.rejects(queueApprovedRebuild(dir, topic, drama, batch), /第 3 集/);
  await appendEntry(journal, { ...last, editPlanSha: batch[0]!.sha });
  await assert.rejects(queueApprovedRebuild(dir, topic, drama, batch), /第 3 集/);
  await appendEntry(journal, last);
  assert.equal((await episodeRecords(journal)).get("21")?.stage, "approved");
  await queueApprovedRebuild(dir, topic, drama, batch);
  const queued = [...(await episodeRecords(journal)).values()];
  assert.ok(queued.every(ep => ep.stage === "pending_upload" && ep.allowRebuild && !ep.recoveryState));
  assert.deepEqual(queued.map(ep => ep.declaration), [2, 2, 1]);
  await assert.rejects(queueApprovedRebuild(dir, topic, drama, batch), /已交接/);
});
const publishForm =
  uploadForm(false, "request.feeds.forEach(f=>f.topicId=Number(window.selectedDrama))").replace(
    "cards.appendChild(card);",
    'card.insertAdjacentHTML("beforeend", \'<button>添加至已有短剧</button><button onclick="panel.hidden=false">新建短剧</button>\');cards.appendChild(card);',
  ) +
  '<div id="panel" hidden><input id="dramaTitle" placeholder="请输入短剧的标题"><input id="poster" type="file" data-testid="beast-core-upload-input" accept=".jpg">' +
  '<img data-retry-status="success" src="blob:preview" style="height:24px;width:18px"><span>更换封面</span>' +
  '<label data-testid="beast-core-checkbox"><input id="allVideos" type="checkbox"><span>将所上传视频全部添加至此短剧</span></label>' +
  '<label data-testid="beast-core-checkbox"><input id="terms" type="checkbox"><span>我已阅读并同意</span></label>' +
  '<button id="createButton"><span>确认创建</span></button></div><script>' +
  "createButton.onclick=async()=>{if(!allVideos.checked||!terms.checked||!poster.files.length)return;" +
  'const response=await fetch("/mms/gaia/topic/short_play/create",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({anchor_uid:"123",title:dramaTitle.value})});' +
  "window.selectedDrama=(await response.json()).result;panel.hidden=true;" +
  'for(const card of cards.children){card.dataset.choice=0;card.querySelector("input").value=""}};</script>';

test(
  "failed drama uses a complete verified netdisk copy and rebuilds exactly once, even after a lost receipt",
  { timeout: 150_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pdd-full-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const browser = await chromium.launch({ channel: "chromium", headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext({ serviceWorkers: "block" });
    const dir = join(root, accountKey, uid, topic);
    const localPath = join(root, "source");
    await mkdir(localPath, { recursive: true });
    const build = (filter: string, file: string, jpg = false) =>
      execFileSync(
        resolveFfmpegExecutablePath(),
        [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          filter,
          ...(jpg
            ? ["-frames:v", "1"]
            : [
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=44100:cl=mono",
                "-t",
                "31",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-b:v",
                "6600k",
                "-minrate",
                "6600k",
                "-maxrate",
                "6600k",
                "-bufsize",
                "13200k",
                "-x264-params",
                "nal-hrd=cbr:force-cfr=1",
                "-c:a",
                "aac",
              ]),
          file,
        ],
        { windowsHide: true },
      );
    const edit = join(root, "edit.mp4");
    build("color=red:size=1080x1920:duration=31", edit);
    build("color=blue:size=1080x1920:duration=31", join(localPath, "1.mp4"));
    build("color=yellow:size=100x200:duration=31", join(localPath, "第2集.mp4"));
    build("color=red:size=900x1200", join(localPath, "封面.jpg"), true);
    const sha = await digest(edit);
    const acceptedDir = join(dir, "22", "已验收", sha);
    await mkdir(acceptedDir, { recursive: true });
    await copyFile(edit, join(acceptedDir, named(2)));
    const journal = join(dir, "history.jsonl");
    const member = { feedId: "22", position: 2, sha, declaration: 2 };
    const row: Entry = {
      ...member,
      order,
      title,
      desc: title + "-2",
      count: 3,
      auditStatus: 2,
      allowRebuild: true,
      stage: "pending_upload",
      editPlan: "删去 31 秒后的片尾",
      editPlanSha: sha,
      time: Date.now(),
    };
    await appendEntry(journal, row);
    const events: string[] = [];
    let refuseDelete = true,
      refuseCreate = true;
    let deleted = false,
      created = false,
      published = false,
      permission = false,
      extraIssue = false,
      mutate = false;
    let publishBlocked = false;
    let modified = 10;
    let detailStatus = 2;
    let tip: string | undefined;
    const options: Parameters<typeof runEpisodeInBrowser>[1] = {
      accountKey,
      accountProfileName: "机构",
      outputRoot: root,
      userDataDir: root,
      checkAccount: async () => {},
      config: { creatorName: "达人" },
      resolveFullDrama: async (name) => {
        assert.equal(name, title);
        events.push("resolve");
        return { shareText: "fixture" };
      },
      ensureBaiduNetdiskResource: async (req) => {
        assert.deepEqual(
          [
            req.shareText,
            req.resourceName,
            req.episodeCount,
            req.downloadEpisodeVideos,
            req.downloadAssetMaterials,
            req.requiredPosterImages,
          ],
          ["fixture", title, 3, true, true, 1],
        );
        events.push("download");
        if (mutate) modified++;
        return { localPath };
      },
    };
    const run = () =>
      runEpisodeInBrowser({ context, release: async () => {} }, options, {
        action: "upload",
        uid,
        topic,
        batch: [member],
      });
    const writes: unknown[] = [];
    await context.route("**/*", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const ok = (result: unknown) => route.fulfill({ json: { success: true, result } });
      switch (path) {
        case "/home/management":
          return route.fulfill({
            contentType: "text/html",
            body: '<script>fetch("/api/cafe/anchor/list_signed_anchors")</script>',
          });
        case "/api/cafe/anchor/list_signed_anchors":
          return ok({
            model: [
              { anchor_uid: uid, anchor_name: "达人", permit_operate: true, upload_video: true },
            ],
            total: 1,
            page: 1,
            page_size: 10,
          });
        case "/home/creator/manage":
        case "/home/creator/shortplayManage":
          return route.fulfill({ contentType: "text/html", body: "<main></main>" });
        case "/mms/gaia/topic/list": {
          const topic_list = created
            ? [{ topic_id: newTopic, title, plan_count: 3, status: 0 }]
            : deleted
              ? []
              : [
                  {
                    topic_id: topic,
                    title,
                    plan_count: 3,
                    status: 2,
                    reject_tips: tip,
                    user_can_delete: permission,
                    agency_short_play_del_audit_status: 4,
                    wait_online: false,
                    charge: 0,
                    gmt_modified: modified,
                  },
                ];
          return ok({ has_more: false, total_count: topic_list.length, topic_list });
        }
        case "/mms/gaia/topic/query/detail": {
          const id = String(request.postDataJSON().topic_id);
          if (id === topic && !deleted)
            return ok({
              topic_id: topic,
              topic_title: title,
              feeds_count: 3,
              status: 1,
              short_play_audit_status: detailStatus,
              charge: 0,
              feed_list: order.map((feed_id, i) => ({
                feed_id,
                desc: title + "-" + (i + 1),
                status: i === 1 || extraIssue ? 3 : 1,
                publish_time: 10,
              })),
            });
          if (id === newTopic && published)
            return ok({
              topic_id: newTopic,
              topic_title: title,
              feeds_count: 3,
              status: 1,
              short_play_audit_status: 3,
              feed_list: newIds.map((feed_id, i) => ({
                feed_id,
                desc: named(i + 1).slice(0, -4),
                status: 1,
                publish_time: 50,
              })),
            });
          return route.abort();
        }
        case "/mms/backbone/mcn/video/query":
          return ok({
            total: 1,
            feeds: [
              {
                feedId: "22",
                desc: title + "-2",
                status: 300,
                liveStatus: 1,
                memo: "需修改",
                publishTime: 10,
                mediaUrl: "https://fixture.pddugc.com/2.mp4",
              },
            ],
          });
        case "/mms/gaia/topic/delete":
          if (refuseDelete) {
            events.push("refused-delete");
            return route.fulfill({ json: { success: false, errorMsg: "平台未允许删除" } });
          }
          events.push("delete");
          writes.push(request.postDataJSON());
          deleted = true;
          return ok(true);
        case "/home/creator/publish":
          events.push(deleted ? "upload" : "preflight");
          if (publishBlocked) return route.fulfill({ contentType: "text/html; charset=utf-8", body: "<div role='alert'>请先在手机端进入多多视频-个人主页-创作者中心，按要求完成实名认证即可发文</div>" });
          return route.fulfill({ contentType: "text/html", body: publishForm });
        case "/mms/gaia/topic/short_play/create":
          if (refuseCreate) {
            events.push("refused-create");
            return route.fulfill({ json: { success: false, errorMsg: "平台未通过建剧请求" } });
          }
          events.push("create");
          writes.push(request.postDataJSON());
          created = true;
          return ok(newTopic);
        case "/mms/backbone/mcn/video/publish":
          events.push("publish");
          writes.push(request.postDataJSON());
          published = true;
          return ok({ feedIds: newIds });
        default:
          return route.abort();
      }
    });

    await assert.rejects(run(), /未允许直接删除/);
    permission = true;
    detailStatus = 1;
    await assert.rejects(run(), /审核失败状态无法确认/);
    detailStatus = 4;
    await assert.rejects(run(), /审核失败状态无法确认/);
    tip = "1.短剧内违规视频占比较高，全剧不予分发。";
    extraIssue = true;
    await assert.rejects(run(), /未加入任务/);
    tip = "1.与站内已有短剧重复，全剧不予分发。";
    await assert.rejects(run(), /未加入任务/);
    tip = undefined;
    detailStatus = 2;
    extraIssue = true;
    await assert.rejects(run(), /未加入任务/);
    extraIssue = false;
    await appendEntry(journal, { ...row, stage: "approved", auditStatus: undefined, newId: "777" });
    const legacy = (hash: string) =>
      runEpisodeInBrowser({ context, release: async () => {} }, options, {
        action: "queue_rebuild",
        confirmed: true,
        uid,
        topic,
        batch: [{ ...member, sha: hash }],
      });
    await assert.rejects(legacy("b".repeat(64)), /版本已变化/);
    assert.equal((await episodeRecords(journal)).get("22")?.stage, "approved");
    assert.equal((await legacy(sha)).mode, "rebuild");
    await assert.rejects(legacy(sha), /旧任务/);
    assert.equal((await episodeRecords(journal)).get("22")?.stage, "pending_upload");
    assert.deepEqual(events, []);
    await assert.rejects(run(), /缺第 3 集/);
    build("color=green:size=1080x1920:duration=31", join(localPath, title + "-3.mp4"));
    mutate = true;
    await assert.rejects(run(), /下载期间原剧发生变化/);
    assert.deepEqual(events, ["resolve", "download", "resolve", "download"]);
    events.length = 0;
    mutate = false;
    publishBlocked = true;
    await assert.rejects(run(), /账号未完成实名认证/);
    assert.equal(deleted, false, "a blocked publisher must retain the original drama");
    assert.deepEqual(events, ["resolve", "download", "preflight"]);
    publishBlocked = false;
    events.length = 0;
    const start = Date.now();
    await assert.rejects(run(), /平台未允许删除/);
    assert.equal((await readRebuild(dir))?.phase, "prepared");
    assert.equal(deleted, false);
    assert.deepEqual(events, ["resolve", "download", "preflight", "refused-delete"]);
    refuseDelete = false;
    events.length = 0;
    await assert.rejects(run(), /平台未通过建剧请求/);
    assert.equal((await readRebuild(dir))?.phase, "deleted");
    assert.deepEqual(events, ["resolve", "download", "preflight", "delete", "upload", "refused-create"]);
    refuseCreate = false;
    const result = await run();
    assert.ok(Date.now() - start >= 50000);
    assert.equal(result.stage, "rebuilt");
    assert.equal(result.newTopic, newTopic);
    assert.deepEqual(events, [
      "resolve",
      "download",
      "preflight",
      "delete",
      "upload",
      "refused-create",
      "upload",
      "create",
      "publish",
    ]);
    assert.deepEqual(writes[0], { anchor_uid: uid, topic_id: topic, source_type: 9 });
    assert.deepEqual(writes[1], { anchor_uid: uid, title });
    const { feeds } = writes[2] as {
      feeds: { desc: string; anchorDeclarationType: number; topicId: number }[];
    };
    assert.deepEqual(
      feeds.map((f) => [f.desc, f.anchorDeclarationType, f.topicId]),
      [1, 2, 3].map((n) => [named(n).slice(0, -4), n === 2 ? 2 : 1, 81]),
    );
    const state = await readRebuild(dir);
    assert.ok(state);
    assert.equal(state.phase, "done");
    assert.deepEqual(state.publishedIds, newIds);
    const stage = await restoreStagedDrama(dir, state, new Map([[2, row]]));
    assert.deepEqual(
      stage.files.map((f) => f.sha),
      [
        await digest(join(localPath, "1.mp4")),
        sha,
        await digest(join(localPath, title + "-3.mp4")),
      ],
    );
    assert.notEqual(await digest(join(localPath, "第2集.mp4")), sha);
    const [drama] = await listEpisodeHistory(root);
    assert.equal(drama?.mode, "rebuild");
    assert.equal(drama?.rebuild?.published, 3);
    const [entry] = drama!.episodes;
    assert.deepEqual(
      [entry?.stage, entry?.newTopic, entry?.newId, entry?.editPlan],
      ["rebuilt", "81", "502", row.editPlan],
    );
    const audit = await runEpisodeInBrowser({ context, release: async () => {} }, options, {
      action: "review_drama",
      uid,
      topic,
    });
    assert.equal(audit.dramaAuditTopic, newTopic);
    assert.equal(audit.dramaAuditStatus, 0);
    const [monitored] = await listEpisodeHistory(root);
    assert.equal(monitored?.dramaAuditTopic, newTopic);
    assert.equal(monitored?.dramaAuditStatus, 0);
    assert.equal(monitored?.episodes[0]?.stage, "rebuilt");
    assert.doesNotMatch(await readFile(join(dir, "rebuild.jsonl"), "utf8"), /fixture|https?:/);
    events.length = 0;
    await appendEntry(journal, row);
    await saveRebuild(dir, { ...state, phase: "publishing", pendingCount: 3, publishedIds: [] });
    const claim = (target?: { title: string } | { topic: string; uid: string }) =>
      runEpisodeInBrowser({ context, release: async () => {} }, options, {
        action: "next",
        target,
      });
    assert.match(String((await claim({ title })).reason), /已有整剧重建任务/);
    assert.equal((await claim({ uid, topic: newTopic })).state, "skipped");
    assert.equal((await claim()).state, "empty");
    assert.equal((await run()).stage, "rebuilt");
    assert.equal((await episodeRecords(journal)).get("22")?.newId, "502");
    assert.deepEqual(events, []);
    await appendEntry(journal, row);
    await saveRebuild(dir, { ...state, phase: "creating", newTopic: undefined, publishedIds: [] });
    await assert.rejects(run(), /禁止自动重复建剧/);
    await writeFile(stage.files[0]!.file, "changed");
    await assert.rejects(run(), /与原重建批次不一致/);
    assert.deepEqual(events, []);
  },
);

test("rebuild reuses only a validated platform cover, otherwise falls back to the netdisk poster", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pdd-rebuild-cover-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = execFileSync(
    resolveFfmpegExecutablePath(),
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=red:size=900x1200",
      "-frames:v",
      "1",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-",
    ],
    { windowsHide: true },
  );
  const url = "https://uimg.pddugc.com/poster.jpeg";
  let calls = 0;
  const read: typeof fetch = async (input, init) => {
    calls++;
    assert.ok(input instanceof URL);
    assert.equal(input.href, url);
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.redirect, "error");
    return new Response(image, { headers: { "content-type": "image/jpeg" } });
  };
  for (const source of [
    undefined,
    "http://uimg.pddugc.com/a",
    "https://uimg.pddugc.com.other.test/a",
    "https://a@uimg.pddugc.com/a",
  ]) {
    assert.equal(await prepareOriginalCover(dir, source, undefined, read), false);
  }
  assert.equal(calls, 0);
  assert.equal(
    await prepareOriginalCover(
      dir,
      url,
      undefined,
      async () => new Response("invalid", { headers: { "content-type": "text/plain" } }),
    ),
    false,
  );
  assert.equal(
    await prepareOriginalCover(
      dir,
      url,
      undefined,
      async () =>
        new Response(image, {
          headers: { "content-type": "image/jpeg", "content-length": "9000000" },
        }),
    ),
    false,
  );
  assert.equal(await prepareOriginalCover(dir, url, undefined, read), true);
  assert.equal(calls, 1);
  assert.ok((await readFile(join(dir, "cover-3x4.jpg"))).length > 0);
});

test("full download filenames match numbered episodes exactly and reject duplicates, unknown and empty files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pdd-file-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of ["剧名-第2集.mp4", "剧名-1.mp4", "第03集.MP4", "04.mov", "EP05.mp4"])
    await writeFile(join(dir, file), "test");
  const actual = await fullDramaFiles(dir, "剧名", 5);
  assert.deepEqual(
    actual.map((file) => file.slice(dir.length + 1)),
    ["剧名-1.mp4", "剧名-第2集.mp4", "第03集.MP4", "04.mov", "EP05.mp4"],
  );
  await assert.rejects(fullDramaFiles(dir, "其他剧", 5), /集号/);
  await assert.rejects(fullDramaFiles(dir, "剧名", 6), /缺第 6 集/);
  await assert.rejects(fullDramaFiles(dir, "剧名", 4), /超出/);
  await writeFile(join(dir, "6.mp4"), "");
  await assert.rejects(fullDramaFiles(dir, "剧名", 6), /文件为空/);
  await writeFile(join(dir, "6.mp4"), "test");
  await writeFile(join(dir, "2.mp4"), "test");
  await assert.rejects(fullDramaFiles(dir, "剧名", 6), /重号/);
});
