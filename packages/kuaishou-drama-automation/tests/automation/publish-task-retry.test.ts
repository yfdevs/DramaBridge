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
    locator: () => ({}),
    addLocatorHandler: async () => {},
    goto: async () => {},
    getByText: () => ({ waitFor: async () => {} }),
    waitForLoadState: async () => {},
    evaluate: async (callback: (arg: unknown) => unknown, arg: unknown) => callback(arg),
  }) as unknown as Page;
}

function videoDetail(missing = -1) {
  return Response.json({ result: 1, successful: true, data: { episodeList:
    Array.from({ length: taskConfig.episodeCount }, (_, orderNo) => ({ orderNo, videoStatus: orderNo === missing ? 0 : 1 })),
  } });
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
    if (_url.endsWith("/videoUpload/detail")) return videoDetail();
    const request = JSON.parse(String(init.body));
    queried.push(request.miniSeriesTitle);
    return new Response(
      JSON.stringify({
        result: 1,
        successful: true,
        data: {
          data: [
            {
              miniSeriesId: queried.length,
              courseName: request.miniSeriesTitle,
              auditStatus: [2, 3, 5][queried.length - 1],
              saleType: 3, seriesPackageSaleType: [0],
            },
          ],
        },
      }),
    );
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
    if (_url.endsWith("/videoUpload/detail")) return videoDetail();
    const request = JSON.parse(String(init.body));
    queried.push(request.miniSeriesTitle);
    return new Response(JSON.stringify({ result: 1, successful: true, data: { data: [{
      miniSeriesId: queried.length, courseName: request.miniSeriesTitle,
      auditStatus: 2, saleType: 3, seriesPackageSaleType: [0],
    }] } }));
  });
  const result = await runPublishTask(context, initial, {}, { taskConfig, resourceName: "任务页恢复测试" }, async () => {
    assert.fail("submitted versions must not upload again");
  });
  assert.deepEqual(result, ["ad-unlock", "ad-unlock-2", "ad-unlock-3"]);
  assert.deepEqual(queried, ["测试短剧", "测试剧二", "测试剧三"]);
  assert.equal(opened, 1);
  assert.equal(closed, 1);
});

test("material preparation failure affects missing versions while submitted versions still count as success", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (_url.endsWith("/videoUpload/detail")) return videoDetail();
    const { miniSeriesTitle } = JSON.parse(String(init.body));
    return new Response(
      JSON.stringify({
        result: 1,
        successful: true,
        data: {
          data:
            miniSeriesTitle === "测试短剧"
              ? [
                  {
                    miniSeriesId: 1,
                    courseName: miniSeriesTitle,
                    auditStatus: 2,
                    saleType: 3, seriesPackageSaleType: [0],
                  },
                ]
              : [],
        },
      }),
    );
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
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      if (url.endsWith("/videoUpload/detail")) {
        queried.push(request.miniSeriesId);
        return videoDetail(request.miniSeriesId === missingVersion ? 4 : -1);
      }
      const items = request.saleType === null ? [{
        courseName: request.miniSeriesTitle, miniSeriesId: titles.indexOf(request.miniSeriesTitle) + 1,
        auditStatus: 3, saleType: 3, seriesPackageSaleType: [0],
      }] : [];
      return Response.json({ result: 1, successful: true, data: { data: items } });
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
