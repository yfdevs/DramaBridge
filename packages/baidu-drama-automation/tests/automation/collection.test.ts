import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import type { APIRequestContext } from "playwright";
import { BaiduLoginRequired, checkBaiduLogin, keepBaiduAlive, collectBaidu, fetchBaiduDramas, parseBaiduReport } from "../../src/automation/collection.js";

function response(data: unknown) {
  return { ok: () => true, json: async () => ({ errno: 0, data }), body: async () => data, dispose() {} };
}

function page(currentPage: number, totalCount = 21) {
  const list = Array.from({ length: Math.min(20, totalCount - (currentPage - 1) * 20) }, (_, index) => ({
    nid: "009000000000000000" + (index + (currentPage - 1) * 20), title: "同名", unhuman_playlet: 1,
    audit_msg: "  内容重复  ", status: index === 0 ? "forbidden" : "publish", video_num: index === 0 ? null : 15,
  }));
  return { page: { currentPage, totalCount, totalPage: Math.ceil(totalCount / 20), pageSize: 20 }, list };
}

async function excel(rows: (number | string)[][]) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("作品数据").addRows(rows);
  return Buffer.from(await book.xlsx.writeBuffer());
}

test("20 per page, final partial page, both free comic exports and unchanged same-name rows", async () => {
  const header = ["短剧名称", "时间", "累计获利播放量"];
  const reports = [await excel([header, ["同名", "2026-12-01", "1,234"], ["同名", "2026-12-02", 0]]),
    await excel([header, ["转免", "2026-12-03", 12]])];
  const categories: number[] = [];
  let polls = 0;
  const api = {
    async post(url: string, { form }: { form: Record<string, number | string> }) {
      assert.ok(url.endsWith("/cms-ui/common/download"));
      assert.equal(form.business_key, "open_playlet_free_content");
      assert.equal(form.unhuman_playlet, 1);
      categories.push(Number(form.is_pay2free_playlet));
      return response({ id: categories.length });
    },
    async get(url: string, { params }: { params: Record<string, number> }) {
      if (url.endsWith("/pcui/article/lists")) {
        assert.equal(params.pageSize, 20);
        return response(page(params.currentPage));
      }
      if (url.endsWith("/download_task")) {
        if (!polls++) return response({ task_status_en: "in_progress" });
        return response({ task_status_en: "completed", result_url: "https://bj.bcebos.com/report/" + params.id });
      }
      return response(reports[Number(url.slice(-1)) - 1]);
    },
  } as unknown as APIRequestContext;
  const result = await collectBaidu(api);
  assert.deepEqual(categories, [0, 1]);
  assert.equal(result.dramas[0].failureReason, "内容重复");
  assert.ok(!("failureReason" in result.dramas[1]));
  assert.equal(result.dramas.length, 21);
  assert.equal(result.dramas[0].seriesId, "0090000000000000000");
  assert.equal(result.dramas[0].status, "forbidden");
  assert.equal(result.dramas[0].statusName, "已下线");
  assert.deepEqual(result.playbacks.map(p => [p.playCount, p.isPayToFree, p.freeDate]),
    [[1234, false, null], [0, false, null], [12, true, "2026-12-03"]]);
  assert.deepEqual(await parseBaiduReport(await excel([]), true), []);
  await assert.rejects(parseBaiduReport(await excel([["播放量"]]), false), /累计获利播放量/);
});

test("keep an unknown platform status without assigning a display label", async () => {
  const result = page(1, 1);
  result.list[0].status = "new_state";
  const api = { async get() { return response(result); } } as unknown as APIRequestContext;
  const [drama] = await fetchBaiduDramas(api);
  assert.equal(drama.status, "new_state");
  assert.equal(drama.statusName, null);
});

test("incomplete, moving or overlapping pages cannot be uploaded", async () => {
  for (const reason of ["missing", "moving", "overlap"]) {
    const api = {
      async get(_url: string, { params }: { params: { currentPage: number } }) {
        const i = params.currentPage;
        const data = page(i, i === 2 && reason === "moving" ? 22 : 21);
        if (i === 2 && reason === "missing") data.list = [];
        if (i === 2 && reason === "overlap") data.list = [page(1).list[0]];
        return response(data);
      },
    } as unknown as APIRequestContext;
    await assert.rejects(fetchBaiduDramas(api), /分页不完整|重复 ID/);
  }
});

test("Baidu distinguishes expired sessions, permission errors and invalid responses without leaking response data", async () => {
  const api = (errno: unknown, status = 200) => ({
    get: async () => ({
      ok: () => status === 200, status: () => status, dispose() {},
      json: async () => ({ errno, errmsg: "private data" }),
    }),
  }) as unknown as APIRequestContext;
  for (const code of [20040001, "20040001"]) {
    assert.equal(await checkBaiduLogin(api(code)), "login-required");
    await assert.rejects(fetchBaiduDramas(api(code)), BaiduLoginRequired);
  }
  assert.equal(await checkBaiduLogin(api(null, 401)), "login-required");
  assert.equal(await checkBaiduLogin(api(null, 403)), "unknown");
  await assert.rejects(fetchBaiduDramas(api(12345)), error => error instanceof Error &&
    error.message.includes("短剧列表第 1 页") && error.message.includes("errno=12345") && !error.message.includes("private"));
  await assert.rejects(fetchBaiduDramas(api(null, 503)), /HTTP 503/);
});

test("Baidu does not replay a rejected export or present it as a failed list login", async () => {
  let attempts = 0;
  const api = {
    get: async () => response(page(1, 1)),
    post: async () => {
      attempts++;
      return { ok: () => true, json: async () => ({ errno: "40012" }), dispose() {} };
    },
  } as unknown as APIRequestContext;
  await assert.rejects(collectBaidu(api), /免费漫剧创建导出任务失败.*40012/);
  assert.equal(attempts, 1);
});

test("Baidu saved-session keep-alive checks only the portal first page on 10001402", async t => {
  const { chromium } = await import("playwright");
  const cookies = [{ name: "example", value: "refreshed" }];
  const snapshot = { cookies: [], origins: [] };
  let closed = 0;
  const api = {
    get: async () => ({ ok: () => true, json: async () => ({ errno: "10001402" }), dispose() {} }),
    storageState: async () => snapshot,
  } as unknown as APIRequestContext;
  t.mock.method(chromium, "launch", async () => ({
    async newPage(options: { storageState: unknown }) {
      assert.equal(options.storageState, snapshot);
      return {
        async goto(url: string) { assert.ok(url.endsWith("/builder/rc/playletPlat/content")); },
        async waitForResponse() {
          return { status: () => 200, json: async () => ({ errno: 0, data: page(1) }) };
        },
        context: () => ({ cookies: async () => cookies }),
      };
    },
    async close() { closed++; },
  }));
  assert.equal(await checkBaiduLogin(api), "unknown");
  assert.deepEqual(await keepBaiduAlive(api), cookies);
  assert.equal(closed, 1);
});
