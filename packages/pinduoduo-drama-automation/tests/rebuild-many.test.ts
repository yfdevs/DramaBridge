import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium, type Page } from "playwright";
import {
  readRebuild,
  rebuildProgress,
  saveRebuild,
  type RebuildState,
} from "../src/repair/rebuild-log.js";
import {
  awaitingTopicSync,
  publishRebuiltDrama,
  verifyCreatedEpisodes,
} from "../src/repair/rebuild-publish.js";
import { digest, episodeFileName } from "../src/repair/episode-media.js";
import { uploadForm } from "./app/repair-upload-form.js";

const uid = "123",
  topic = "90",
  newTopic = "300",
  title = "晴日测试";
const ids = Array.from({ length: 52 }, (_, i) => String(400 + i));
const name = (i: number) => episodeFileName(title, i + 1);
const initial: RebuildState = {
  uid,
  topic,
  newTopic,
  title,
  phase: "verifying",
  count: 52,
  batchKey: "c".repeat(64),
  publishedIds: ids.slice(0, 50),
  updatedAt: 5,
};
function detail(n: number) {
  const order = ids.slice(0, n);
  return {
    topic_id: newTopic,
    topic_title: title,
    status: 1,
    feeds_count: n,
    order,
    feed_list: order.map((feed_id, i) => ({
      feed_id,
      desc: name(i).slice(0, -4),
      status: 1,
      publish_time: 1,
    })),
  };
}

test("only known pending receipts may wait for incomplete topic synchronization", () => {
  const first: RebuildState = {
    ...initial,
    phase: "publishing",
    publishedIds: [],
    pendingIds: ids.slice(0, 50).reverse(),
    pendingCount: 50,
  };
  assert.equal(awaitingTopicSync(detail(0), first), true);
  assert.equal(awaitingTopicSync(detail(25), first), true);
  assert.equal(awaitingTopicSync(detail(50), first), false);
  assert.equal(awaitingTopicSync(detail(51), first), false);
  assert.equal(awaitingTopicSync(detail(0), { ...first, pendingIds: undefined }), false);
  assert.equal(awaitingTopicSync({ ...detail(0), topic_id: topic }, first), false);
  assert.equal(awaitingTopicSync({ ...detail(0), topic_title: title + "续" }, first), false);
  assert.equal(rebuildProgress(first).awaitingBinding, 50);
  assert.equal(rebuildProgress(first).published, 0);
  assert.equal(rebuildProgress(initial).awaitingBinding, undefined);
  const second: RebuildState = {
    ...initial,
    phase: "publishing",
    pendingIds: ids.slice(50),
    pendingCount: 2,
  };
  assert.equal(awaitingTopicSync(detail(50), second), true);
  assert.equal(awaitingTopicSync(detail(51), second), true);
  assert.equal(awaitingTopicSync(detail(49), second), false);
  const wrong = detail(51);
  wrong.order[50] = "9898";
  assert.equal(awaitingTopicSync(wrong, second), false);
});

test("a delayed topic times out or cancels without publishing again or discarding receipts", async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const pending: RebuildState = {
      ...initial,
      phase: "publishing",
      pendingIds: ids.slice(50).reverse(),
      pendingCount: 2,
    };
    const requests: string[] = [];
    const page = {
      async evaluate(_fn: unknown, { endpoint }: { endpoint: string }) {
        requests.push(endpoint);
        if (cancel) controller.abort();
        return { status: 200, body: { success: true, result: detail(50) } };
      },
    } as unknown as Page;
    await assert.rejects(
      publishRebuiltDrama({
        page,
        signal: controller.signal,
        timeoutMs: cancel ? 60_000 : 0,
        stage: {
          folder: "full-safe",
          cover: "poster.jpg",
          manifest: "f".repeat(64),
          files: ids.map((_, i) => ({ file: name(i), declaration: 1, sha: "a".repeat(64) })),
        },
        state: () => pending,
        checkCurrent: async () => {},
        openPage: async () => assert.fail("must not open a new upload page"),
        save: async () => assert.fail("must preserve the pending receipt"),
        retain: () => {},
      }),
      cancel ? { name: "AbortError" } : /已收到本批 2 集发布回执，新剧暂显示 50 集/,
    );
    assert.deepEqual(requests, ["/mms/gaia/topic/query/detail"]);
    assert.deepEqual(pending.publishedIds, ids.slice(0, 50));
    assert.deepEqual(pending.pendingIds, ids.slice(50).reverse());
  }
});

test("new topic verification checks old receipts, title, order and count", () => {
  const stage = {
    folder: "full-safe",
    cover: "poster.jpg",
    manifest: "f".repeat(64),
    files: ids.map((_, i) => ({ file: name(i), declaration: 1, sha: "a".repeat(64) })),
  };
  assert.deepEqual(verifyCreatedEpisodes(detail(50), initial, stage), ids.slice(0, 50));
  assert.throws(() => verifyCreatedEpisodes(detail(52), initial, stage), /平台集数/);
  assert.throws(
    () => verifyCreatedEpisodes({ ...detail(50), topic_id: topic }, initial, stage),
    /新剧 ID/,
  );
  assert.throws(
    () => verifyCreatedEpisodes({ ...detail(50), topic_title: title + "续" }, initial, stage),
    /剧名/,
  );
  const wrong = detail(50);
  wrong.feed_list[0]!.desc = name(1).slice(0, -4);
  assert.throws(() => verifyCreatedEpisodes(wrong, initial, stage), /第 1 集/);
  assert.throws(
    () =>
      verifyCreatedEpisodes(
        detail(50),
        { ...initial, publishedIds: initial.publishedIds.map((id, i) => (i === 49 ? "999" : id)) },
        stage,
      ),
    /第 50 集/,
  );
  const pending: RebuildState = {
    ...initial,
    phase: "publishing",
    pendingCount: 2,
    pendingIds: ids.slice(50).reverse(),
  };
  // A publish response gives an unordered set only for the current page.
  assert.deepEqual(verifyCreatedEpisodes(detail(52), pending, stage), ids);
  assert.throws(
    () => verifyCreatedEpisodes(detail(52), { ...pending, pendingIds: ["999", ids[50]!] }, stage),
    /回执/,
  );
  const switched = detail(52);
  switched.feed_list[50]!.desc = name(51).slice(0, -4);
  assert.throws(() => verifyCreatedEpisodes(switched, pending, stage), /第 51 集/);
  const earlier = detail(52);
  earlier.order[0] = "999";
  earlier.feed_list[0]!.feed_id = "999";
  assert.throws(() => verifyCreatedEpisodes(earlier, pending, stage), /第 1 集/);
});

test("a resumed publish preserves the exact page receipts and rejects duplicates across batches", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pdd-rebuild-receipts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pending: RebuildState = {
    ...initial,
    phase: "publishing",
    folder: "full-safe",
    manifest: "f".repeat(64),
    pendingCount: 2,
    pendingIds: ids.slice(50).reverse(),
  };
  await saveRebuild(dir, pending);
  for (const pendingIds of [[ids[50]!], [ids[50]!, ids[50]!], [ids[50]!, ids[0]!]]) {
    await assert.rejects(saveRebuild(dir, { ...pending, pendingIds }), /重建记录不一致/);
  }
  const saved = await readRebuild(dir);
  assert.deepEqual(saved?.pendingIds, pending.pendingIds);
  assert.deepEqual(saved?.publishedIds, ids.slice(0, 50));
  await assert.rejects(
    saveRebuild(dir, { ...pending, phase: "verifying", pendingCount: undefined }),
    /重建记录不一致/,
  );
  await saveRebuild(dir, {
    ...pending,
    phase: "done",
    pendingCount: undefined,
    pendingIds: undefined,
    publishedIds: ids,
  });
  assert.equal((await readRebuild(dir))?.pendingIds, undefined);
});

test(
  "resume 52 episodes at the second page, bind only 51–52 to the recorded new ID, never re-create or duplicate the first page",
  { timeout: 80_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pdd-rebuild-many-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const files = await Promise.all(
      ids.map(async (_, i) => {
        const file = join(root, name(i));
        await writeFile(file, String(i));
        return { file, sha: await digest(file), declaration: i === 51 ? 2 : 1 };
      }),
    );
    const stage = { folder: "full-test", cover: "unused", manifest: "e".repeat(64), files };
    const browser = await chromium.launch({ headless: true, channel: "chromium" });
    t.after(() => browser.close());
    const context = await browser.newContext({ serviceWorkers: "block" });
    let state = { ...initial },
      bound = false;
    const posted: string[][] = [];
    const phases: string[] = [];
    const unexpected: string[] = [];
    let syncedReads = 0;
    let pages = 0,
      refuse = true;
    const html =
      uploadForm(false, "request.feeds.forEach(f=>f.topicId=window.boundId);").replace(
        "cards.appendChild(card);",
        'card.insertAdjacentHTML("beforeend", \'<button onclick="bindingPanel.hidden=false">添加至已有短剧</button>\');cards.appendChild(card);',
      ) +
      '<div id="bindingPanel" hidden><div data-testid="beast-core-pullToRefresh">' +
      '<label data-testid="beast-core-checkbox"><input id="drama" type="checkbox"><span>' +
      title +
      "</span></label></div>" +
      '<label data-testid="beast-core-checkbox"><input type="checkbox" id="allVideos"><span>将所上传视频全部添加至此短剧</span></label>' +
      '<button onclick="if(drama.checked&&allVideos.checked){window.boundId=300;bindingPanel.hidden=true}">确认添加</button></div>';
    await context.route("**/*", async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const ok = (result: unknown) => route.fulfill({ json: { success: true, result } });
      switch (path) {
        case "/home/creator/shortplayManage":
          return route.fulfill({ contentType: "text/html", body: "<main></main>" });
        case "/mms/gaia/topic/list":
          return ok({
            has_more: false,
            total_count: 1,
            topic_list: [{ topic_id: newTopic, title, status: 3, plan_count: 52 }],
          });
        case "/mms/gaia/topic/query/detail":
          return ok(detail(bound && ++syncedReads > 1 ? 52 : 50));
        case "/home/creator/publish":
          pages++;
          return route.fulfill({ contentType: "text/html", body: html });
        case "/mms/backbone/mcn/video/publish":
          if (refuse) return route.fulfill({ json: { success: false, errorMsg: "此次未发布" } });
          posted.push(req.postDataJSON().feeds.map((f: { desc: string }) => f.desc));
          bound = true;
          return ok({ feedIds: ids.slice(50).reverse() });
        default:
          if (req.method() === "POST") unexpected.push(path);
          return route.abort();
      }
    });
    const page = await context.newPage();
    await page.goto("https://mcn.pinduoduo.com/home/creator/shortplayManage?uid=" + uid);
    const publish = () =>
      publishRebuiltDrama({
        page,
        checkCurrent: async () => {},
        stage,
        state: () => state,
        openPage: () => context.newPage(),
        save: async (patch) => {
          if (patch.phase) phases.push(patch.phase);
          state = { ...state, ...patch };
        },
        timeoutMs: 10000,
        retain: () => {},
      });
    await assert.rejects(publish(), /此次未发布/);
    assert.deepEqual(state.publishedIds, ids.slice(0, 50));
    assert.equal(state.pendingCount, undefined);
    assert.equal(state.phase, "created");
    assert.deepEqual(posted, []);
    refuse = false;
    phases.length = 0;
    await publish();
    assert.equal(pages, 2);
    assert.equal(syncedReads, 2);
    assert.deepEqual(posted, [[name(50).slice(0, -4), name(51).slice(0, -4)]]);
    assert.equal(state.pendingCount, undefined);
    assert.deepEqual(state.publishedIds, ids);
    assert.equal(state.pendingIds, undefined);
    assert.deepEqual(phases, ["verifying", "uploading", "binding", "publishing", "verifying"]);
    assert.deepEqual(unexpected, []);
  },
);
