import { ensureVideoDescriptions } from "../../src/app/approved-shortplay-cycle.js";
import { uploadDramaBatch } from "../../src/repair/episode-batch.js";
import {
  appendEntries,
  episodeRecords,
  queuedBatch,
  type Entry,
} from "../../src/repair/episode-journal.js";
import { digest, episodeFileName } from "../../src/repair/episode-media.js";
import { resolveEpisodes } from "../../src/repair/episode-works.js";
import { uploadForm } from "./repair-upload-form.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import { chromium, type Browser } from "playwright";
import { publishBatch, uploadDraftBatch } from "../../src/repair/episode-api.js";

const uid = "123";
const declarations = [2, 1];
const feedIds = ["9007199254740993", "102"];
const names = ["测试[剧] - 第2集.mp4", "测试[剧] - 第10集.mp4"];
let browser: Browser;
let folder: string;
let files: string[];

before(async () => {
  folder = await mkdtemp(join(tmpdir(), "pdd-repair-batch-"));
  files = names.map((name) => join(folder, name));
  await Promise.all(files.map((file) => writeFile(file, "mock video")));
  browser = await chromium.launch({ channel: "chromium", headless: true });
});

after(async () => {
  await browser?.close();
  if (folder) await rm(folder, { recursive: true, force: true });
});

async function fixture(
  t: TestContext,
  options: { failed?: boolean; changeRequest?: string; ids?: string[] } = {},
) {
  const page = await browser.newPage({ serviceWorkers: "block" });
  t.after(() => page.close());
  const events: unknown[] = [];
  await page.route("**/*", (route) => {
    const request = route.request();
    switch (new URL(request.url()).pathname) {
      case "/home/creator/publish":
        return route.fulfill({
          contentType: "text/html",
          body: uploadForm(!!options.failed, options.changeRequest ?? ""),
        });
      case "/mms/backbone/mcn/video/publish":
        events.push(request.postDataJSON());
        return route.fulfill({
          json: { success: true, result: { feedIds: options.ids ?? feedIds } },
        });
      default:
        return route.abort();
    }
  });
  return {
    page,
    events,
    upload: () => uploadDraftBatch(page, uid, files, declarations, 5_000),
    publish: (receipt?: (ids: string[]) => Promise<void>, topic?: string) =>
      publishBatch(
        page,
        uid,
        files,
        declarations,
        async () => {
          events.push("saved");
        },
        receipt,
        topic,
      ),
  };
}

describe("repair upload page", { concurrency: 6 }, () => {
  test("Sabo's trailing caret must not trigger rewrites of a correct episode description", async t => {
    const { page, upload } = await fixture(t);
    await upload();
    const editor = page.locator("[contenteditable]").first();
    await editor.evaluate(node => {
      node.innerHTML = '<div class="ace-line">测试[剧] - 第2集</div><span>\u200b</span>';
      node.addEventListener("input", () => { node.setAttribute("data-written", "1"); });
    });
    await ensureVideoDescriptions(page, files);
    assert.equal(await editor.getAttribute("data-written"), null);
    await editor.evaluate(node => { node.innerText = "测试[剧] - 第20集\u200b"; });
    await ensureVideoDescriptions(page, files);
    assert.equal(await editor.innerText(), "测试[剧] - 第2集");
  });

  test("an uncommitted Sabo title is refilled even when its visible text is correct", async (t) => {
    const { page } = await fixture(t);
    await page.setContent(names.map((name,i)=>{
      const text=name.slice(0,-4);
      return '<div><p>文件名：'+name+'</p><div data-testid="beast-core-select"></div>'+
        '<div><div class="sabo-root" contenteditable="true">'+text+'\u200b</div>'+
        '<div class="meter" style="visibility:'+(i?"hidden":"visible")+'"><span>'+
        (i?-1:text.length)+'</span><span> / 500</span></div></div></div>';
    }).join(""));
    await page.evaluate(() => {
      for (const editor of document.querySelectorAll<HTMLElement>(".sabo-root")) {
        const meter=editor.nextElementSibling as HTMLElement;
        editor.addEventListener("input", () => {
          const value=editor.innerText.trim();
          window.setTimeout(() => {
            meter.style.visibility = value ? "visible" : "hidden";
            meter.firstElementChild!.textContent = String(value.length);
          }, 65);
          editor.dataset.retyped="true";
        });
        editor.addEventListener("blur", () => {
          if (meter.style.visibility === "visible")
            editor.dataset.committed = editor.innerText.replace(/\u200b/g,"").trim();
        });
      }
    });
    await ensureVideoDescriptions(page,files);
    const fields=page.locator(".sabo-root");
    assert.equal(await fields.first().getAttribute("data-retyped"),null);
    assert.equal(await fields.last().getAttribute("data-retyped"),"true");
    assert.equal(await fields.first().getAttribute("data-committed"),names[0]!.slice(0,-4));
    assert.equal(await fields.last().getAttribute("data-committed"),names[1]!.slice(0,-4));
  });


  test("a neighbouring card's counter does not validate an unsaved Sabo description", async (t) => {
    const { page } = await fixture(t);
    const text = names[0]!.slice(0, -4);
    await page.setContent(
      '<div><div><p>文件名：' + names[0] + '</p><div data-testid="beast-core-select"></div>' +
        '<div class="sabo-root" contenteditable="true">' + text + '</div></div>' +
        '<div><div class="sabo-root" contenteditable="true">' + text + '</div>' +
        '<div><span>' + text.length + '</span><span> / 500</span></div></div></div>',
    );
    await assert.rejects(ensureVideoDescriptions(page, [files[0]!]), /视频描述未保存.*平台字数 0/);
    assert.equal(await page.locator(".sabo-root").last().innerText(), text);
  });

  test("selects all files once and publishes mixed declarations in input order after recording the batch", async (t) => {
    const { page, upload, publish, events } = await fixture(t);
    await upload();
    assert.equal(await page.evaluate("uploads"), 1);
    // Simulate a cleared editor and a first write lost on blur.
    await page.evaluate(`{
      const editor = cards.lastElementChild.querySelector('[contenteditable]');
      editor.innerText = '';
      editor.addEventListener('blur', () => { editor.innerText = ''; }, { once: true });
    }`);
    assert.deepEqual(events, []);
    let received = 0;
    assert.deepEqual(
      await publish(async (ids) => {
        received = Date.now();
        assert.deepEqual(ids, feedIds);
      }),
      feedIds,
    );
    assert.ok(
      received > 0 && Date.now() - received > 2_000,
      "record receipt before the 10-second settle finishes",
    );
    assert.ok(Date.now() - (await page.evaluate<number>("lastClick")) >= 10_000);
    assert.deepEqual(await page.evaluate("[clicks, attempts]"), [1, 1]);
    assert.deepEqual(events, [
      "saved",
      {
        uid,
        feeds: [
          { vid: "video-0", desc: "测试[剧] - 第2集", anchorDeclarationType: 2 },
          { vid: "video-1", desc: "测试[剧] - 第10集", anchorDeclarationType: 1 },
        ],
      },
    ]);
  });

  test("rejects duplicate names and missing declarations before opening the page", async (t) => {
    const { page } = await fixture(t);
    await assert.rejects(
      uploadDraftBatch(page, uid, [files[0], names[0]], declarations, 5_000),
      /同名/,
    );
    await assert.rejects(uploadDraftBatch(page, uid, files, [1], 5_000), /声明/);
    assert.equal(page.url(), "about:blank");
  });

  test("a failed second upload prevents publishing any video", async (t) => {
    const { page, upload, publish, events } = await fixture(t, { failed: true });
    await assert.rejects(upload(), /第10集.*视频上传失败/);
    await assert.rejects(publish(), /尚未全部上传成功/);
    assert.equal(await page.evaluate("clicks"), 0);
    assert.deepEqual(events, []);
  });

  test("changed card order or account aborts before the first click", async (t) => {
    const { page, upload, publish } = await fixture(t);
    await upload();
    await page.evaluate("cards.prepend(cards.lastElementChild)");
    await assert.rejects(publish(), /集序/);
    await page.evaluate("history.replaceState(null, '', '?uid=456')");
    await assert.rejects(publish(), /账号/);
    assert.equal(await page.evaluate("clicks"), 0);
  });

  test("a card that loses its success marker during confirmation stops the entire request", async (t) => {
    const { upload, publish, events } = await fixture(t, {
      changeRequest: "cards.lastElementChild.querySelector('span').innerText = '正在上传中';",
    });
    await upload();
    await assert.rejects(publish(), /尚未全部上传成功/);
    assert.deepEqual(events, []);
  });

  for (const changeRequest of [
    "request.uid = '456';",
    "request.feeds.reverse();",
    "request.feeds[1].vid = request.feeds[0].vid;",
    "request.feeds[1].shortPlayId = '999';",
    "request.feeds.pop();",
  ]) {
    test(`checks every outgoing feed and blocks the whole batch for ${changeRequest}`, async (t) => {
      const { upload, publish, events } = await fixture(t, { changeRequest });
      await upload();
      await assert.rejects(publish(), /已拦截/);
      assert.deepEqual(events, []);
    });
  }

  for (const changeRequest of [
    "request.feeds[0].topicId='81';request.feeds[1].topicId='7';",
    "request.feeds.forEach(f=>f.topicId='81'); request.feeds[1].shortPlayId='81';",
    "request.feeds[0].topicId='81';",
  ]) {
    test(
      "requires every rebuilt episode to bind only to the new ID " + changeRequest,
      async (t) => {
        const { upload, publish, events } = await fixture(t, { changeRequest });
        await upload();
        await assert.rejects(publish(undefined, "81"), /已拦截/);
        assert.deepEqual(events, []);
      },
    );
  }

  test("an incomplete receipt stays unconfirmed and a delayed site retry never reaches the server", async (t) => {
    const { page, upload, publish, events } = await fixture(t, {
      ids: [feedIds[0]],
      changeRequest: "setTimeout(send, 1200);",
    });
    await upload();
    await assert.rejects(publish(), /PINDUODUO_PUBLISH_RESULT_INCOMPLETE/);
    assert.ok(Date.now() - (await page.evaluate<number>("lastClick")) >= 10_000);
    assert.equal(await page.evaluate("attempts"), 2);
    assert.equal(events.length, 2);
    assert.equal(events[0], "saved");
  });
});

for (const failLast of [true, false])
  test(
    failLast
      ? "a failed file on the second page of a 52-video drama keeps both pages unpublished"
      : "a complete 52-video drama publishes 50 + 2 exactly once and saves every receipt in order",
    { timeout: 120_000 },
    async (t) => {
      const title = "整剧补传";
      const dir = join(folder, failLast ? "partial" : "complete");
      const journal = join(dir, "history.jsonl");
      const order = Array.from({ length: 52 }, (_, i) => String(1001 + i));
      const sha = await digest(files[0]);
      const rows: Entry[] = order.map((feedId, i) => ({
        feedId,
        position: i + 1,
        order,
        sha,
        title,
        stage: "pending_upload",
        declaration: 1,
        time: Date.now(),
      }));
      for (const row of rows) {
        const path = join(dir, row.feedId, "已验收", sha);
        await mkdir(path, { recursive: true });
        await writeFile(join(path, episodeFileName(title, row.position)), "mock video");
      }
      await appendEntries(journal, rows);
      const drama = resolveEpisodes(
        {
          topic_title: title,
          topic_id: "22",
          feeds_count: 52,
          order,
          status: 1,
          feed_list: rows.map((row) => ({
            feed_id: row.feedId,
            desc: title + "-" + row.position,
            publish_time: 10,
            status: 3,
          })),
        },
        [],
        [],
        52,
      );
      const pages: Awaited<ReturnType<typeof fixture>>[] = [];
      const ids = rows.map((_, i) => String(9001 + i));
      const upload = uploadDramaBatch({
        dir,
        uid,
        journal,
        batch: queuedBatch(rows),
        drama,
        timeoutMs: 10_000,
        verifyAccount: async () => {},
        readLive: async () => {
          assert.equal(pages.length, 2);
          assert.ok(pages.every((p) => !p.events.length));
          return drama;
        },
        retain: () => {},
        openPage: async () => {
          const draft = await fixture(t, {
            failed: failLast && pages.length === 1,
            ids: ids.slice(50 * pages.length, 50 * (pages.length + 1)),
          });
          pages.push(draft);
          return draft.page;
        },
      });
      if (failLast) {
        await assert.rejects(upload, /第52集.*视频上传失败/);
        assert.equal(queuedBatch((await episodeRecords(journal)).values()).length, 52);
      } else {
        const { results } = await upload;
        assert.deepEqual(
          results.map((row) => row.newId),
          ids,
        );
        const records = await episodeRecords(journal);
        assert.deepEqual(
          rows.map((row) => records.get(row.feedId)?.newId),
          ids,
        );
        assert.equal(queuedBatch(records.values()).length, 0);
      }
      assert.equal(pages.length, 2);
      for (const [index, draft] of pages.entries()) {
        assert.equal(draft.events.length, failLast ? 0 : 1);
        if (!failLast) {
          const body = draft.events[0] as { feeds: { desc: string }[] };
          assert.deepEqual(
            body.feeds.map((f) => f.desc),
            rows
              .slice(50 * index, 50 * (index + 1))
              .map((row) => title + " - 第" + row.position + "集"),
          );
        }
        assert.deepEqual(
          await draft.page.evaluate("[uploads, cards.children.length, clicks, attempts]"),
          [1, index ? 2 : 50, failLast ? 0 : 1, failLast ? 0 : 1],
        );
      }
    },
  );
