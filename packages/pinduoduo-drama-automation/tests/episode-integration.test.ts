import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import {
  handoffEpisode,
  listEpisodeHistory,
  processRepairQueue,
  runEpisodeCommand,
  runEpisodeInBrowser,
} from "../src/repair/episode-workflow.js";
import { appendEntry } from "../src/repair/episode-journal.js";
import { uploadForm } from "./app/repair-upload-form.js";

test(
  "an omitted severe episode and an out-of-order episode are downloaded by ID and submitted once together",
  { timeout: 100_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "drama-batch-works-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const browser = await chromium.launch({ channel: "chromium", headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext({ serviceWorkers: "block" });
    const accountKey = "a".repeat(64),
      uid = "123",
      topic = "7",
      title = "同名测试";
    const severe = "9007199254740993123",
      bound = "9007199254740993124";
    const options = {
      accountKey,
      accountProfileName: "机构",
      outputRoot: root,
      userDataDir: root,
      checkAccount: async () => {},
      config: { creatorName: "达人" },
    };
    const run = (input: Parameters<typeof runEpisodeInBrowser>[2]) =>
      runEpisodeInBrowser({ context, release: async () => {} }, options, input);
    const order = [46, 48, 49, 50];
    let publishPages = 0,
      queries = 0,
      blankName = false;
    const posted: unknown[] = [];
    let publishedAt = 0;
    const works = [
      {
        feedId: bound,
        desc: title + "-50",
        status: 300,
        liveStatus: 1,
        mediaUrl: "https://fixture.pddugc.com/50.mp4",
        memo: "画面拼接",
        publishTime: 10,
      },
      {
        feedId: severe,
        desc: title + "-第47集.",
        status: 202,
        liveStatus: 2,
        mediaUrl: "https://fixture.pddugc.com/47.mp4",
        memo: "严重违规",
        publishTime: 10,
      },
    ];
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
          return route.fulfill({ contentType: "text/html", body: "<main></main>" });
        case "/mms/gaia/topic/list":
          return ok({
            has_more: false,
            total_count: 1,
            topic_list: [{ topic_id: topic, title, plan_count: 50, status: 0 }],
          });
        case "/mms/gaia/topic/query/detail":
          return ok({
            topic_id: topic,
            topic_title: title,
            feeds_count: order.length,
            status: 1,
            feed_list: order.map((n) => ({
              feed_id: n === 50 ? bound : String(n),
              desc: n === 49 && blankName ? "" : title + "-" + n,
              status: n === 50 || (n === 49 && blankName) ? 3 : 1,
              publish_time: 10,
            })),
          });
        case "/mms/backbone/mcn/video/query":
          queries++;
          if (!request.postDataJSON().desc) return ok({ total: 0, feeds: [] });
          assert.equal(request.postDataJSON().desc, title);
          assert.equal(request.postDataJSON().uid, uid);
          if (publishedAt && request.postDataJSON().status === 0) {
            const fresh = [50, 47].map((n) => ({
              feedId: "880" + n,
              desc: title + " - 第" + n + "集",
              publishTime: publishedAt,
            }));
            return ok({ total: works.length + fresh.length, feeds: [...fresh, ...works] });
          }
          return ok({ total: 2, feeds: works });
        case "/home/creator/publish":
          publishPages++;
          return route.fulfill({ contentType: "text/html", body: uploadForm(false, "") });
        case "/mms/backbone/mcn/video/publish":
          posted.push(request.postDataJSON());
          // The site's receipt array is not in request order.
          publishedAt = Date.now();
          return ok({ feedIds: ["88050", "88047"] });
        default:
          return route.abort();
      }
    });
    const sample = join(root, "source.mp4"),
      candidate = join(root, "edit.mp4");
    const ffmpeg = resolveFfmpegExecutablePath();
    execFileSync(
      ffmpeg,
      ["-v", "error", "-f", "lavfi", "-i", "color=size=96x96:duration=1", sample],
      { windowsHide: true },
    );
    const downloads: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: URL) => {
      downloads.push(url.pathname);
      return new Response(await readFile(sample));
    });
    const next = await run({ action: "next", target: { title } });
    assert.equal(next.count, 50);
    assert.deepEqual(downloads, ["/47.mp4", "/50.mp4"]);
    const results = next.results as {
      position: number;
      feedId: string;
      unbound: boolean;
      reason: string;
      video: string;
    }[];
    assert.deepEqual(
      results.map((ep) => [ep.position, ep.feedId, ep.unbound, ep.reason]),
      [
        [47, severe, true, "严重违规"],
        [50, bound, false, "画面拼接"],
      ],
    );
    assert.doesNotMatch(JSON.stringify(next), /https?:|mediaUrl/);
    assert.doesNotMatch(
      await readFile(join(root, accountKey, uid, topic, "history.jsonl"), "utf8"),
      /https?:|mediaUrl/,
    );
    assert.ok(results[0]!.video.endsWith(title + " - 第47集.mp4"));
    await assert.rejects(run({ action: "download", uid, topic, positions: [4] }), /没有唯一匹配/);
    execFileSync(
      ffmpeg,
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=size=1080x1920:rate=24:duration=31",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=44100:cl=stereo:d=31",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-b:v",
        "7M",
        "-minrate",
        "7M",
        "-maxrate",
        "7M",
        "-bufsize",
        "7M",
        "-x264-params",
        "nal-hrd=cbr",
        "-c:a",
        "aac",
        candidate,
      ],
      { windowsHide: true },
    );
    const queryCount = queries;
    const handoff = async (ep: (typeof results)[number]) => {
      const { position, feedId, video } = ep;
      await copyFile(candidate, video);
      const input = { action: "prepare", uid, topic, position, feedId };
      const preview = await runEpisodeCommand(options, input);
      const [{ sha }] = preview.results as { sha: string }[];
      assert.equal((preview.results as { requiresEditPlan: boolean }[])[0]!.requiresEditPlan, true);
      await assert.rejects(runEpisodeCommand(options, { ...input, reviewed: sha }), /缺少修改方案/);
      const editPlan = "剪去 6–9 秒重复画面，保留其余剧情";
      await runEpisodeCommand(options, { ...input, editPlan });
      const ready = await runEpisodeCommand(options, { ...input, reviewed: sha });
      assert.equal((ready.results as { editPlan: string }[])[0]!.editPlan, editPlan);
      assert.equal((ready.results as { stage: string }[])[0]!.stage, "ready");
      return handoffEpisode(root, {
        accountKey,
        uid,
        topic,
        position,
        feedId,
        sha,
        declaration: position === 47 ? 2 : 1,
      });
    };
    const drain = () =>
      processRepairQueue(
        root,
        (cmd) => run(cmd as Parameters<typeof run>[0]),
        () => false,
      );
    assert.deepEqual((await handoff(results[1]!)).batch.waiting, [47]);
    await drain();
    assert.equal(publishPages, 0);
    assert.equal(queries, queryCount);
    assert.equal((await handoff(results[0]!)).batch.ready, true);
    await drain();
    await drain();
    const row = (await listEpisodeHistory(root))[0]!;
    assert.deepEqual(
      row.episodes.map((ep) => [ep.position, ep.newId, ep.stage]),
      [
        [47, "88047", "accepted"],
        [50, "88050", "accepted"],
      ],
    );
    assert.equal(publishPages, 1);
    assert.ok(row.episodes.every((ep) => ep.newId === ep.matchedReceipt));
    publishedAt = 0;
    assert.deepEqual(posted, [
      {
        uid,
        feeds: [
          { vid: "video-0", desc: title + " - 第47集", anchorDeclarationType: 2 },
          { vid: "video-1", desc: title + " - 第50集", anchorDeclarationType: 1 },
        ],
      },
    ]);

    // A historic upload labelled by array position must never mask a separate, missing ID.
    const oldRoot = join(root, "old");
    const dir = join(oldRoot, accountKey, uid, topic);
    await mkdir(dir, { recursive: true });
    await appendEntry(join(dir, "history.jsonl"), {
      position: 49,
      feedId: bound,
      stage: "approved",
      newId: "88050",
      order: ["46", "48", "49", bound],
      time: Date.now(),
      title,
    });
    const previous = (action: "get" | "create") =>
      runEpisodeInBrowser(
        { context, release: async () => {} },
        { ...options, outputRoot: oldRoot },
        { action, uid, topic },
      );
    const checked = await previous("get");
    assert.deepEqual(checked.mismatches, [
      { position: 50, recordedPosition: 49, feedId: bound, desc: title + "-50" },
    ]);
    blankName = true;
    const created = await previous("create");
    assert.deepEqual(created.added, [47]);
    assert.deepEqual(created.existing, [50]);
    const held = (await listEpisodeHistory(oldRoot))[0]!;
    assert.match(held.batch.hold!, /缺少明确集号/);
    assert.equal(held.episodes.find((ep) => ep.feedId === bound)?.stage, "approved");
    assert.equal(held.episodes.find((ep) => ep.feedId === bound)?.position, 49);
    blankName = false;
    assert.deepEqual((await previous("create")).added, []);
    assert.equal((await listEpisodeHistory(oldRoot))[0]!.batch.hold, undefined);
    // A task whose only remaining video is untitled must not be handed out
    // forever by the account-wide scan.
    blankName = true;
    for (const [position, feedId, stage, newId] of [
      [47, severe, "approved", "88047"],
      [49, "49", "downloaded", undefined],
    ] as const) {
      await appendEntry(join(dir, "history.jsonl"), {
        position,
        feedId,
        stage,
        newId,
        order: ["46", "48", "49", bound],
        time: Date.now(),
        title,
      });
    }
    const scan = await runEpisodeInBrowser(
      { context, release: async () => {} },
      { ...options, outputRoot: oldRoot },
      { action: "next" },
    );
    assert.equal(scan.state, "empty");
    assert.match((scan.paused as { reason: string }[])[0]!.reason, /缺少明确集号/);
    assert.equal(posted.length, 1);
  },
);
