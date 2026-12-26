import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Page } from "playwright";
import { observeQqLogin } from "../../electron/platforms/qq-drama/login-diagnostics";

test("QQ login only reports coarse failure categories during login", async () => {
  let route = "login";
  const page = Object.assign(new EventEmitter(), { url: () => "https://aishortdrama.qq.com/cpplatform#/" + route });
  const events: unknown[] = [];
  const stop = observeQqLogin(page as unknown as Page, event => events.push(event));
  function send(status: number, host = "aishortdrama.qq.com") {
    const request = {
      resourceType: () => "xhr", url: () => "https://" + host + "/sms?phone=private",
      failure: () => ({ errorText: "private" }),
    };
    page.emit("request", request);
    if (!status) return page.emit("requestfailed", request);
    page.emit("response", {
      request: () => request, status: () => status, headers: () => ({ "content-type": "application/json" }),
      json: async () => ({ code: 111111, msg: "操作繁忙 private", token: "private" }),
    });
  }
  send(429);
  send(503);
  send(0);
  send(200);
  send(403, "other.example");
  await new Promise(resolve => setImmediate(resolve));
  route = "drama/add";
  send(503);
  stop();
  route = "login";
  send(429);
  assert.deepEqual(events, [
    { stage: "短信", status: 429, reason: "请求频繁" },
    { stage: "短信", status: 503, reason: "服务端错误" },
    { stage: "短信", status: null, reason: "网络请求失败" },
    { stage: "短信", status: 200, reason: "操作繁忙" },
  ]);
});
