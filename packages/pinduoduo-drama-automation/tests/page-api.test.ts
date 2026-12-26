import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import { requestPinduoduoPageApi } from "../src/repair/page-api.js";

const endpoint = "/mms/backbone/mcn/video/query";
test("temporary native 40002 reads retry the same query without opening or refreshing a tab", async () => {
  let calls = 0;
  const body = { uid: "123", page: 3 };
  const page = { url: () => "https://mcn.pinduoduo.com/home/creator/manage?uid=123",
    isClosed: () => false, evaluate: async (_: unknown, params: unknown) => {
      assert.deepEqual(params, { endpoint, body });
      return ++calls < 3 ? { status: 200, body: { success: false, error_code: 40002 } }
        : { status: 200, body: { success: true, result: { feeds: [] } } };
    } } as unknown as Page;
  const result = await requestPinduoduoPageApi(page, endpoint, body);
  assert.equal(calls, 3);
  assert.equal((result.body as { success: boolean }).success, true);
});
test("read retries are bounded and login/rate-limit errors are returned without a loop", async () => {
  for (const code of [40002, 40001, 429]) {
    let calls = 0;
    const page = { url: () => "https://mcn.pinduoduo.com/home/creator/manage?uid=123", isClosed: () => false,
      evaluate: async () => { calls++; return { status: 200, body: { success: false, errorCode: code } }; },
    } as unknown as Page;
    await requestPinduoduoPageApi(page, endpoint, {});
    assert.equal(calls, code === 40002 ? 3 : 1);
  }
});
test("changed pages stop retries, and no publishing/edit endpoint can enter the read retry helper", async () => {
  let calls = 0, url = "https://mcn.pinduoduo.com/home/creator/manage?uid=123";
  const page = { url: () => url, isClosed: () => false, evaluate: async () => {
    calls++; url = "https://mcn.pinduoduo.com/home/creator/manage?uid=999";
    return { status: 200, body: { success: false, errorCode: 40002 } };
  } } as unknown as Page;
  await requestPinduoduoPageApi(page, endpoint, {});
  assert.equal(calls, 1);
  for (const forbidden of ["/mms/gaia/topic/edit", "/mms/gaia/topic/delete", "/mms/gaia/topic/short_play/create"])
    await assert.rejects(requestPinduoduoPageApi(page, forbidden, {}), /不支持的采集接口/);
  assert.equal(calls, 1);
});
