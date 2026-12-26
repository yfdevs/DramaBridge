import assert from "node:assert/strict";
import test from "node:test";
import { CollectionBackend } from "../../electron/platforms/shared/collection-backend";

const base = "http://127.0.0.1:9091";
const path = "/qq/collection/dramas" as const;
const payload = { accountId: "001", dramas: [{ seriesId: "123", verifyStatus: 0 }] };

test("collection uses admin login, dynamic headers and a stable key only for the same write", async () => {
  let logins = 0;
  const keys: string[] = [];
  const backend = new CollectionBackend(base + "/", "admin", "test", async (url, init) => {
    assert.equal(init?.method, "POST");
    const data = JSON.parse(String(init?.body));
    if (url === base + "/api/b/auth/login") {
      assert.deepEqual(data, { username: "admin", password: "test" });
      return Response.json({ message: "OK", data: { tokenName: "X-Session", tokenValue: "raw" + ++logins } });
    }
    assert.equal(url, base + "/api/b" + path);
    assert.deepEqual(data, payload);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("X-Session"), "raw" + logins);
    const key = headers.get("Idempotency-Key");
    assert.ok(key);
    keys.push(key);
    return keys.length === 1 ? Response.json({ code: 401 }, { status: 401 }) : Response.json({ code: 0, data: true });
  });
  await backend.request(path, payload);
  await backend.request(path, payload);
  assert.equal(logins, 2);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[1], keys[2]);
});

test("collection never replays uncertain writes or accepts false receipts", async () => {
  for (const fail of [
    () => Response.json({ code: 0, data: false }),
    () => Response.json({ code: 400, msg: "拒绝", data: true }),
    () => new Response("<html>", { status: 502 }),
    () => { throw new Error("timeout"); },
  ]) {
    let writes = 0;
    const backend = new CollectionBackend(base, "admin", "test", async url => {
      if (String(url).endsWith("/auth/login")) return Response.json({ data: { tokenName: "Authorization", tokenValue: "raw" } });
      writes++;
      return fail();
    });
    await assert.rejects(backend.request(path, payload));
    assert.equal(writes, 1);
  }
});

test("missing admin credentials cannot fall back to the task server", async () => {
  const backend = new CollectionBackend(base, "", "", async () => assert.fail("unexpected network request"));
  await assert.rejects(backend.login(), /采集服务/);
});

test("concurrent platform jobs share a login and renew once if both receive 401", async () => {
  let logins = 0;
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith("/auth/login")) {
        return Response.json({ data: { tokenName: "Authorization", tokenValue: String(++logins) } });
      }
      const stale = new Headers(init?.headers).get("Authorization") === "1";
      return Response.json(stale ? { code: 401 } : { code: 0, data: true });
    };
    const first = CollectionBackend.shared(base, "admin", "test");
    const second = CollectionBackend.shared(base, "admin", "test");
    assert.equal(first, second);
    await Promise.all([first.request(path, payload), second.request("/weibo/collection/dramas", payload)]);
    assert.equal(logins, 2);
    assert.notEqual(first, CollectionBackend.shared(base, "admin", "changed"));
  } finally {
    globalThis.fetch = original;
  }
});

test("a missing failure_reason column requires migration and never silently drops the reason", async () => {
  let writes = 0;
  const backend = new CollectionBackend(base, "admin", "test", async (url, init) => {
    if (String(url).endsWith("/auth/login")) return Response.json({ data: { tokenName: "Authorization", tokenValue: "raw" } });
    writes++;
    assert.equal(JSON.parse(String(init?.body)).dramas[0].failureReason, "资料不全");
    return Response.json({ code: 500, msg: "采集表尚未升级，缺少failure_reason列，无法保存failureReason" });
  });
  await assert.rejects(backend.request("/baidu/collection/dramas", { dramas: [{ failureReason: "资料不全" }] }),
    /failure_reason.*增量迁移.*无需重新登录/);
  assert.equal(writes, 1);
});
