import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { BrowserContext, Page } from "playwright";
import { runPublishTask } from "../../src/automation/publish-runner.js";
import { KuaishouDramaVariantFailures } from "../../src/automation/variant-results.js";
import { classifyFailStage } from "../../src/app/runtime.js";
import { kuaishouDramaTaskSchema } from "../../src/shared/types.js";

const taskConfig = kuaishouDramaTaskSchema.parse({
  title: "测试短剧",
  episodeCount: 10,
  publishType: "三个广告版本",
  adVersion2Title: "测试剧二",
  adVersion3Title: "测试剧三",
  summary: "这是一段用于验证快手短剧发布版本重试逻辑的剧情简介。".repeat(4),
  genderChannel: "不限",
  categories: ["脑洞"],
  plotTags: ["其他"],
  productionOrganization: "测试制作方",
});

function pageWithoutUpload() {
  return Object.assign(new EventEmitter(), {
    isClosed: () => false,
    close: async () => {},
    locator: () => ({ waitFor: async () => {} }),
    addLocatorHandler: async () => {},
    goto: async () => {},
    getByText: () => ({ waitFor: async () => {} }),
    waitForLoadState: async () => {},
    evaluate: async (callback: (arg: unknown) => unknown, arg: unknown) => callback(arg),
  }) as unknown as Page;
}

function videoDetail(missing = -1) {
  return Response.json({ result: 1, successful: true, data: { episodeInfoList:
    Array.from({ length: taskConfig.episodeCount }, (_, index) => ({
      episodeSeqNo: index + 1, videoResourceId: index + 100,
      videoPreviewUrl: index === missing ? null : `https://example.test/episode-${index + 1}.mp4`,
    })),
  } });
}

function suggestResponse(name: string, id: number | null) {
  return Response.json({ result: 1, successful: true, data: {
    items: id === null ? [] : [{ name, id }], nextCursor: "-1",
  } });
}

function listResponse(name: string, id: number, status: number) {
  return Response.json({ result: 1, successful: true, data: { data: [{
    seriesId: id, seriesName: name, contentType: 2,
    seriesAuditStatus: status, seriesRevenueList: [{ code: 2, desc: "IAA" }],
  }], totalCount: 1 } });
}

const contextWithoutUpload = Object.assign(new EventEmitter(), {
  browser: () => null,
  newPage: async () => {
    assert.fail("no upload tab should be opened");
  },
}) as unknown as BrowserContext;

test("an entirely submitted task succeeds on retry without downloading or preparing materials", async (t) => {
  const queried: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (_url.endsWith("/info/episodeInfo")) return videoDetail();
    const request = JSON.parse(String(init.body));
    if (_url.endsWith("/suggest")) {
      queried.push(request.keyword);
      return suggestResponse(request.keyword, queried.length);
    }
    assert.ok(_url.endsWith("/query/list"));
    const id = request.seriesIdList[0];
    return listResponse(queried[id - 1]!, id, [2, 3, 4][id - 1]!);
  });
  const result = await runPublishTask(
    contextWithoutUpload,
    pageWithoutUpload(),
    {},
    { taskConfig, resourceName: "无需本地素材" },
    async () => {
      assert.fail("completed versions must not depend on local materials");
    },
  );
  assert.deepEqual(queried, ["测试短剧", "测试剧二", "测试剧三"]);
  assert.deepEqual(result, ["ad-unlock", "ad-unlock-2", "ad-unlock-3"]);
});

test("recovers a stale query tab and checks every version while the browser remains open", async (t) => {
  const initial = pageWithoutUpload();
  initial.evaluate = async () => { throw new Error("Target page, context or browser has been closed"); };
  const replacement = pageWithoutUpload();
  let opened = 0;
  let closed = 0;
  replacement.close = async () => { closed++; };
  const context = Object.assign(new EventEmitter(), {
    browser: () => ({ isConnected: () => true }),
    newPage: async () => { opened++; return replacement; },
  }) as unknown as BrowserContext;
  const queried: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (_url.endsWith("/info/episodeInfo")) return videoDetail();
    const request = JSON.parse(String(init.body));
    if (_url.endsWith("/suggest")) {
      queried.push(request.keyword);
      return suggestResponse(request.keyword, queried.length);
    }
    assert.ok(_url.endsWith("/query/list"));
    const id = request.seriesIdList[0];
    return listResponse(queried[id - 1]!, id, 2);
  });
  const result = await runPublishTask(context, initial, {}, { taskConfig, resourceName: "任务页恢复测试" }, async () => {
    assert.fail("submitted versions must not upload again");
  });
  assert.deepEqual(result, ["ad-unlock", "ad-unlock-2", "ad-unlock-3"]);
  assert.deepEqual(queried, ["测试短剧", "测试剧二", "测试剧三"]);
  assert.equal(opened, 1);
  assert.equal(closed, 1);
});

test("incomplete existing drafts prepare cover materials before resuming episode upload", async (t) => {
  const task = { ...taskConfig, publishType: "广告" as const, adVersionCount: 1 };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/info/episodeInfo")) return videoDetail(4);
    const request = JSON.parse(String(init.body));
    if (url.endsWith("/suggest")) return suggestResponse(request.keyword, 1);
    return listResponse(task.title, 1, 1);
  });
  let prepared = false;
  await assert.rejects(runPublishTask(contextWithoutUpload, pageWithoutUpload(), {},
    { taskConfig: task, resourceName: task.title }, async needsFormMaterials => {
      assert.equal(needsFormMaterials, true, "existing drafts still require local episode covers");
      prepared = true;
      throw new Error("draft-cover-preparation-probe");
    }), /draft-cover-preparation-probe/);
  assert.equal(prepared, true);
});

test("material preparation failure affects missing versions while submitted versions still count as success", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (_url.endsWith("/info/episodeInfo")) return videoDetail();
    const request = JSON.parse(String(init.body));
    if (_url.endsWith("/suggest")) return suggestResponse(request.keyword, request.keyword === "测试短剧" ? 1 : null);
    assert.ok(_url.endsWith("/query/list"));
    assert.deepEqual(request.seriesIdList, [1]);
    return listResponse("测试短剧", 1, 2);
  });
  let preparations = 0;
  await assert.rejects(
    runPublishTask(
      contextWithoutUpload,
      pageWithoutUpload(),
      {},
      { taskConfig, resourceName: "缺少素材" },
      async (needsForm) => {
        preparations += 1;
        assert.equal(needsForm, true);
        throw new Error("没有进入分享文件列表。提取尝试=0；重新打开=2；readyState=loading");
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof KuaishouDramaVariantFailures);
      assert.deepEqual(error.succeeded, ["ad-unlock"]);
      assert.deepEqual(
        error.failures.map((f) => f.variant.kind),
        ["ad-unlock-2", "ad-unlock-3"],
      );
      assert.equal(classifyFailStage(error), "UPLOAD_FILE");
      assert.match(error.message, /快手上传素材准备失败/);
      assert.match(error.message, /没有进入分享文件列表/);
      assert.match(error.message, /readyState=loading/);
      return true;
    },
  );
  assert.equal(preparations, 1);
});

for (const [count, missingVersion] of [[1, 0], [13, 0], [13, 8]]) {
  test(`duplicate title reconciliation: ${count} ad variants, missing version ${missingVersion}`, async t => {
    const titles = Array.from({ length: count }, (_, i) => `重名短剧${i + 1}`);
    const task = { ...taskConfig, publishType: "广告多版本" as const, title: titles[0], adVersionCount: count, adVersionTitles: titles.slice(1) };
    const queried: number[] = [];
    const suggestionCounts = new Map<string, number>();
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      if (url.endsWith("/info/episodeInfo")) {
        queried.push(request.seriesId);
        return videoDetail(request.seriesId === missingVersion ? 4 : -1);
      }
      if (url.endsWith("/suggest")) {
        const previous = suggestionCounts.get(request.keyword) ?? 0;
        suggestionCounts.set(request.keyword, previous + 1);
        // Simulate a concurrent uploader creating the exact title after initial preflight.
        return suggestResponse(request.keyword, previous === 0 ? null : titles.indexOf(request.keyword) + 1);
      }
      assert.ok(url.endsWith("/query/list"));
      const id = request.seriesIdList[0];
      return listResponse(titles[id - 1]!, id, 3);
    });
    function duplicatePage() {
      const page = pageWithoutUpload();
      page.bringToFront = async () => { throw new Error("KUAISHOU_DRAMA_WARNING_MESSAGE: 已有相同的短剧标题"); };
      return page;
    }
    const context = Object.assign(new EventEmitter(), { browser: () => null, newPage: async () => duplicatePage() }) as unknown as BrowserContext;
    const run = runPublishTask(context, duplicatePage(), {}, { taskConfig: task, resourceName: task.title });
    if (missingVersion) {
      await assert.rejects(run, (error: unknown) => {
        assert.ok(error instanceof KuaishouDramaVariantFailures);
        assert.equal(error.succeeded.length, 12);
        assert.equal(error.failures.length, 1);
        assert.equal(error.failures[0].variant.title, titles[missingVersion - 1]);
        assert.match(error.message, /第 5 集/);
        return true;
      });
    } else assert.equal((await run).length, count);
    assert.deepEqual(queried, titles.map((_, i) => i + 1));
  });
}
