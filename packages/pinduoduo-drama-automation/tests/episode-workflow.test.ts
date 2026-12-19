import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import {
  listEpisodeHistory,
  runEpisodeInBrowser,
  handoffEpisode,
  processRepairQueue,
} from "../src/repair/episode-workflow.js";
import {
  allowedVideoHop,
  digest,
  downloadOriginal,
  episodePaths,
  episodeFileName,
  repairTiming,
} from "../src/repair/episode-media.js";

test("only known HTTPS video origins can delegate to rotating CDN nodes", () => {
  const origin = new URL("https://video4-x.pddpic.com/a");
  const cdn = new URL("https://test.v1d.pkoplink.com:54416/a");
  assert.ok(allowedVideoHop(cdn, origin));
  assert.ok(allowedVideoHop(new URL("https://test.jomoxc.com/a"), origin));
  assert.ok(!allowedVideoHop(cdn));
  assert.ok(!allowedVideoHop(cdn, cdn));
  for (const raw of [
    "http://test.v1d.pkoplink.com:9305",
    "https://test.jomoxc.com:22",
    "https://test.jomoxc.com.example.org",
    "https://user@test.jomoxc.com",
    "https://127.0.0.1:9305",
  ]) {
    assert.ok(!allowedVideoHop(new URL(raw), origin));
  }
});

test("a broken stream resumes only at the exact byte and version of the validated CDN file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pdd-resume-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "fixture.mp4"), dest = join(dir, "video.mp4");
  execFileSync(resolveFfmpegExecutablePath(), [
    "-v", "error", "-f", "lavfi", "-i", "color=size=96x96:duration=1", source,
  ]);
  const bytes = await readFile(source);
  const origin = "https://video4-x.pddpic.com/o";
  const node = "https://test.v1d.pkoplink.com:54416/o";
  const etag = '"version1"';
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    requests++;
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "manual");
    if (url.href === origin) return new Response(null, { status: 302, headers: { location: node } });
    assert.equal(url.href, node);
    const headers = new Headers(options.headers);
    if (requests === 2) {
      let sent = false;
      return new Response(new ReadableStream({
        pull(controller) {
          if (sent) return controller.error(new TypeError("terminated"));
          sent = true;
          controller.enqueue(bytes.subarray(0, 256));
        },
      }), { headers: { etag, "content-length": String(bytes.length) } });
    }
    assert.equal(headers.get("range"), "bytes=256-");
    assert.equal(headers.get("if-range"), etag);
    return new Response(bytes.subarray(256), {
      status: 206,
      headers: { etag, "content-range": "bytes 256-" + (bytes.length - 1) + "/" + bytes.length },
    });
  });
  await downloadOriginal(async () => origin, dest, 1000);
  assert.equal(requests, 3);
  assert.deepEqual(await readFile(dest), bytes);
});

test("short edits use matching picture and chained audio speeds", () => {
  assert.throws(() => repairTiming(0));
  for (const seconds of [5, 12.6, 14.27, 15, 29.97, 30, 31, 60]) {
    const { speed, audio } = repairTiming(seconds);
    const factors = audio.split(",").map((filter) => Number(filter.split("=")[1]));
    assert.ok(factors.every((f) => f >= 0.5 && f <= 1));
    assert.equal(
      factors.reduce((a, b) => a * b, 1),
      speed,
    );
    assert.ok(seconds / speed > 30);
    if (seconds > 30.6) assert.equal(speed, 1);
  }
});

test("expired links are refreshed before retrying", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pdd-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "fixture.mp4");
  execFileSync(resolveFfmpegExecutablePath(), [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=size=96x96:duration=1",
    source,
  ]);
  const calls: boolean[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) =>
    url.pathname === "/expired"
      ? new Response(null, { status: 403 })
      : new Response(await readFile(source)),
  );
  await downloadOriginal(
    async (refresh) => {
      calls.push(refresh);
      return "https://video4-x.pddpic.com/" + (refresh ? "valid" : "expired");
    },
    join(dir, "result.mp4"),
    1000,
  );
  assert.deepEqual(calls, [false, true]);
});

test("episode names separate original, edited and revised files while preserving old paths", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pdd-names-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(episodeFileName(" 烟火巷里的相亲局 ", 34), "烟火巷里的相亲局 - 第34集.mp4");
  assert.doesNotMatch(episodeFileName("剧/名:测试?", 1), /[\\/:?]/);
  const source = join(dir, "原片.mp4");
  const video = join(dir, "成片.mp4");
  await writeFile(source, "original");
  await writeFile(video, "edit");
  assert.deepEqual(await episodePaths(dir, "剧名", 1), { source, video });
  const revised = await episodePaths(dir, "剧名", 1, "a".repeat(64));
  assert.equal(revised.video, join(dir, "成片-aaaaaaaaaaaa", "剧名 - 第1集.mp4"));
});

test("discovery and explicit selection share a persistent list; upload once and replace only after approval", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramabridge-episodes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const browser = await chromium.launch({
    channel: process.platform === "win32" ? "msedge" : "chromium",
    headless: true,
  });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const timeout = setTimeout(() => void browser.close(), 60000);
  t.after(() => clearTimeout(timeout));
  const accountKey = "a".repeat(64),
    uid = "27",
    topic = "48",
    feedId = "9011111111111111111",
    newId = "9011111111111111199";
  const options = {
    accountKey,
    accountProfileName: "测试机构",
    userDataDir: root,
    outputRoot: root,
    checkAccount: async () => {},
    config: { creatorName: "测试达人" },
  };
  const run = (input: Parameters<typeof runEpisodeInBrowser>[2]) =>
    runEpisodeInBrowser({ context, release: async () => {} }, options, input);
  const item = { topic_id: topic, title: "测试剧", plan_count: 2, status: 1 };
  const fixture = join(root, "sample.mp4");
  execFileSync(resolveFfmpegExecutablePath(), [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=size=96x96:duration=1",
    fixture,
  ]);
  let lookups = 0,
    downloads = 0,
    sequential = false,
    secondReads = 0;
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.hostname, "fixture.pddugc.com");
    downloads++;
    return new Response(await readFile(fixture));
  });
  let order = ["123", feedId],
    published = 0,
    edited = 0,
    approved = false;
  await context.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let result: unknown;
    switch (path) {
      case "/home/management":
        return route.fulfill({
          contentType: "text/html",
          body: '<script>fetch("/api/cafe/anchor/list_signed_anchors")</script>',
        });
      case "/api/cafe/anchor/list_signed_anchors":
        result = {
          model: [
            { anchor_uid: uid, anchor_name: "测试达人", permit_operate: true, upload_video: true },
          ],
          total: 1,
          page: 1,
          page_size: 10,
        };
        break;
      case "/home/creator/manage":
      case "/home/creator/shortplayManage":
        return route.fulfill({ contentType: "text/html", body: "<main></main>" });
      case "/mms/gaia/topic/list":
        if (route.request().postDataJSON().title === "重名") {
          const duplicate = { ...item, title: "重名" };
          result = route.request().postDataJSON().page_context
            ? { topic_list: [{ ...duplicate, topic_id: "77" }], total_count: 2, has_more: false }
            : {
                topic_list: [{ ...duplicate, page_context: "more" }],
                total_count: 2,
                has_more: true,
              };
          break;
        }
        result = sequential
          ? {
              topic_list: [item, { ...item, topic_id: "49", title: "下一部", plan_count: 1 }],
              total_count: 2,
              has_more: false,
            }
          : { topic_list: [item], total_count: 1, has_more: false };
        break;
      case "/mms/gaia/topic/query/detail":
        if (String(route.request().postDataJSON().topic_id) === "49") {
          secondReads++;
          result = {
            topic_id: "49",
            topic_title: "下一部",
            status: 2,
            feeds_count: 1,
            feed_list: [
              {
                feed_id: "321",
                status: 3,
                desc: "下一部 - 第1集",
                reject_tip: "字幕问题",
                publish_time: Date.now(),
                media_url: "https://fixture.pddugc.com/2.mp4",
              },
            ],
          };
          break;
        }
        result = {
          topic_id: topic,
          topic_title: item.title,
          status: 1,
          topic_cover: "cover",
          creator_type: 1,
          feeds_count: 2,
          feed_list: order.map((feed_id) => ({
            feed_id,
            status: feed_id === feedId ? 3 : 1,
            desc: feed_id === "123" ? "测试剧-1" : "测试剧-第2集",
            publish_time: Date.now(),
          })),
        };
        break;
      case "/home/creator/publish":
        return route.fulfill({
          contentType: "text/html",
          body: `<meta charset="utf-8">
            <input type=file data-testid="beast-core-upload-input" accept=".mp4">
            <div>
              <p></p><span>视频上传成功</span>
              <div contenteditable="true"></div>
              <div data-testid="beast-core-select">
                <input data-testid="beast-core-select-htmlInput" readonly>
                <button data-testid="beast-core-select-header" onclick="menuBox.hidden=false">请选择</button>
              </div>
            </div>
            <div data-testid="beast-core-portal" id="menuBox" hidden>
              <button id="ai">含AI生成内容</button>
            </div>
            <button id="publish">一键发布</button>
            <button id="agree" hidden>同意并发布</button>
            <script>
              const choice=document.querySelector('input[readonly]');
              document.querySelector('input[type=file]').onchange=function(){
                document.querySelector('p').innerText='文件名：'+this.files[0].name;
              };
              ai.onclick=()=>{choice.value=ai.innerText;menuBox.hidden=true};
              publish.onclick=()=>{agree.hidden=false};
              agree.onclick=()=>fetch('/mms/backbone/mcn/video/publish',{method:'POST',
                headers:{'content-type':'application/json'},
                body:JSON.stringify({uid:new URL(location.href).searchParams.get('uid'),
                  feeds:[{vid:'asset',anchorDeclarationType:choice.value==='含AI生成内容'?1:0,
                  desc:document.querySelector('[contenteditable]').innerText}]})});
            </script>`,
        });
      case "/mms/backbone/mcn/video/signed_contract/query":
        result = { commonFeedPermission: false, shortPlayActivityVer: { version: "v1" } };
        break;
      case "/mms/backbone/mcn/video/publish":
        assert.deepEqual(route.request().postDataJSON().feeds, [
          { vid: "asset", anchorDeclarationType: 1, desc: "测试剧 - 第2集" },
        ]);
        published++;
        result = { feedIds: [newId] };
        break;
      case "/mms/backbone/mcn/video/query": {
        const query = route.request().postDataJSON();
        if (query.desc) {
          assert.deepEqual(query, {
            uid,
            status: 3,
            pageSize: 5,
            page: 1,
            pageFrom: 602131,
            queryType: 1,
            desc: query.desc,
          });
          lookups++;
          result =
            query.desc === item.title && !edited
              ? {
                  total: 1,
                  feeds: [
                    {
                      feedId,
                      desc: "测试剧-2",
                      status: 300,
                      mediaUrl: "https://fixture.pddugc.com/1.mp4",
                    },
                  ],
                }
              : { total: 0, feeds: [] };
          break;
        }
        const match = route.request().postDataJSON().status === (approved ? 1 : 2);
        result = {
          total: match ? 1 : 0,
          feeds: match
            ? [{ feedId: newId, status: 300, desc: "测试剧 - 第2集", publishTime: Date.now() }]
            : [],
        };
        break;
      }
      case "/api/cafe/video_protocol/query":
        result = {
          map: {
            10001: { protocolId: 51, protocolName: "规则", contentUrl: "https://example.com/1" },
            10002: { protocolId: 52, protocolName: "承诺", contentUrl: "https://example.com/2" },
          },
        };
        break;
      case "/mms/gaia/topic/edit":
        edited++;
        order = route.request().postDataJSON().feed_ids;
        result = {};
        break;
      default:
        return route.abort();
    }
    return route.fulfill({ json: { success: true, result } });
  });
  assert.deepEqual(await run({ action: "check_login" }), {
    verified: true,
    uid,
    creatorName: "测试达人",
  });
  assert.equal(published, 0);
  assert.equal(edited, 0);
  assert.equal((await listEpisodeHistory(root)).length, 0);
  assert.deepEqual((await run({ action: "find" })).results, [
    {
      topic,
      title: item.title,
      count: 2,
      status: 1,
      auditStatus: 1,
      mode: "supplement",
      issues: [{ position: 2, feedId, reason: "作品失效" }],
    },
  ]);
  const create = { action: "create" as const, uid, topic };
  sequential = true;
  const next = { action: "next" as const };
  const named = (title: string) => run({ ...next, target: { title } });
  assert.equal((await named("不存在")).state, "skipped");
  assert.deepEqual((await named("重名")).topics, [topic, "77"]);
  assert.equal((await listEpisodeHistory(root)).length, 0);
  const first = await named(item.title);
  assert.equal(first.count, 2);
  assert.equal(first.topic, topic);
  const [issue] = first.results as Record<string, string>[];
  assert.equal(issue.reason, "作品失效");
  assert.equal(issue.stage, "downloaded");
  assert.equal(
    issue.source,
    join(root, accountKey, uid, topic, feedId, "原片", "测试剧 - 第2集.mp4"),
  );
  assert.equal(
    issue.video,
    join(root, accountKey, uid, topic, feedId, "成片", "测试剧 - 第2集.mp4"),
  );
  assert.deepEqual(await readFile(issue.source), await readFile(fixture));
  const [repairTab] = context.pages();
  assert.ok(repairTab);
  assert.equal((await run(next)).resumed, true);
  assert.equal(context.pages().length, 1);
  assert.equal(context.pages()[0], repairTab);
  await assert.rejects(run({ ...next, target: { uid, topic: "49" } }), /请先完成/);
  assert.equal(secondReads, 0);
  assert.equal(downloads, 1);
  assert.equal(lookups, 3);
  assert.deepEqual((await run(create)).existing, [2]);
  await assert.rejects(run({ ...create, uid: "88" }), /达人/);
  const dir = join(root, accountKey, uid, topic);
  const mock = join(dir, "mock.mp4");
  await writeFile(mock, "fixture");
  const sha = await digest(mock);
  const editPlan = "删除原片 5–8 秒的重复镜头，保留后续对白。";
  const preview = { action: "prepare" as const, uid, topic, position: 2, feedId };
  await writeFile(issue.video, "fixture");
  await assert.rejects(run({ ...preview, position: undefined, editPlan }), /指定集号/);
  await run({ ...preview, editPlan });
  const readPlan = async () => (await listEpisodeHistory(root))[0]!.episodes[0]!.editPlan;
  assert.equal(await readPlan(), editPlan);
  await run(preview);
  assert.equal(await readPlan(), editPlan);
  await writeFile(issue.video, "different fixture");
  await run(preview);
  assert.equal(await readPlan(), undefined);
  const staged = join(dir, feedId, "已验收", sha);
  await mkdir(staged, { recursive: true });
  await writeFile(join(staged, "第2集.mp4"), "fixture");
  const ep = { uid, topic, position: 2, feedId };
  await appendFile(
    join(dir, "history.jsonl"),
    JSON.stringify({
      ...ep,
      order,
      title: item.title,
      sha,
      editPlan,
      editPlanSha: sha,
      stage: "ready",
      time: Date.now(),
    }) + "\n",
  );
  const member = { position: ep.position, feedId, sha, declaration: 1 };
  const upload = { uid, topic, action: "upload" as const, batch: [member] };
  const handoff = { ...ep, accountKey, ...member };
  await assert.rejects(handoffEpisode(root, { ...handoff, sha: "0".repeat(64) }), /版本/);
  assert.equal((await handoffEpisode(root, handoff)).stage, "pending_upload");
  assert.equal((await handoffEpisode(root, handoff)).handedOff, true);
  assert.equal(await readPlan(), editPlan);
  assert.equal(published, 0);
  assert.equal((await named(item.title)).state, "skipped");
  const second = await run(next);
  assert.equal(second.topic, "49");
  assert.equal(downloads, 2);
  assert.equal(secondReads, 1);
  const resumed = await named("下一部");
  assert.equal(resumed.count, 1);
  assert.equal(resumed.resumed, true);
  assert.equal(downloads, 2);
  await processRepairQueue(
    root,
    async () => {
      throw Error("模拟网络故障");
    },
    () => false,
  );
  const failed = (await listEpisodeHistory(root)).find((row) => row.topic === topic)!.episodes[0];
  assert.equal(failed.stage, "upload_failed");
  assert.equal((await handoffEpisode(root, handoff)).stage, "upload_failed");
  assert.equal((await run(next)).topic, "49");
  await handoffEpisode(root, handoff, true);
  await processRepairQueue(
    root,
    (cmd) => run(cmd as typeof upload),
    () => false,
  );
  assert.equal((await handoffEpisode(root, handoff)).stage, "accepted");
  assert.equal(await digest(join(staged, "第2集.mp4")), sha);
  assert.equal(await digest(join(staged, "测试剧 - 第2集.mp4")), sha);
  assert.deepEqual(await readFile(issue.source), await readFile(fixture));
  await assert.rejects(run(upload), /重复/);
  assert.equal(published, 1);
  const review = { ...ep, action: "review" as const, newId };
  assert.equal((await run(review)).stage, "review");
  assert.equal((await run(next)).topic, "49");
  const replace = {
    ...ep,
    action: "replace" as const,
    newId,
    version: "v1",
    agreed: true as const,
    ids: [51, 52] as [number, number],
  };
  await assert.rejects(run(replace), /未通过/);
  approved = true;
  assert.equal((await run(review)).stage, "approved");
  await assert.rejects(run({ ...replace, ids: [10, 11] }), /协议/);
  assert.equal(edited, 0);
  assert.equal((await run(replace)).stage, "replaced");
  assert.deepEqual(order, ["123", newId]);
  assert.equal(edited, 1);
  assert.equal(
    (await listEpisodeHistory(root)).find((row) => row.topic === topic)!.episodes[0].stage,
    "replaced",
  );
  assert.deepEqual((await run({ ...create, positions: [1, 2] })).existing, [2]);
});
