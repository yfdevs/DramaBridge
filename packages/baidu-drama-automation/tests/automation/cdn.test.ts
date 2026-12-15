import assert from "node:assert/strict";
import test from "node:test";
import { createBaiduCdnResolver } from "../../src/automation/cdn.js";

function script() {
  return new Response("const ok = true", { status: 206, headers: { "Content-Type": "application/javascript; charset=utf-8" } });
}

test("healthy desktop network keeps default resolution, shares simultaneous checks and rechecks on restart", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const options = {
    fetchCdnScript: async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return script();
    },
  };
  let candidates = 0;
  const resolve = createBaiduCdnResolver(async () => { candidates++; });
  assert.deepEqual(await Promise.all([resolve(options), resolve(options)]), [[], []]);
  assert.equal(requests.length, 2);
  assert.equal(new Set(requests.map(item => item.url)).size, 2);
  for (const { url, init } of requests) {
    assert.equal(new URL(url).origin, "https://pic.rmb.bdstatic.com");
    assert.ok(new URL(url).pathname.endsWith(".js"));
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.deepEqual(init.headers, { Range: "bytes=0-127" });
  }
  assert.deepEqual(await resolve(options), []);
  assert.equal(requests.length, 4);
  assert.equal(candidates, 0);
});

test("a single bad default script triggers a race and a partial candidate cannot win", async () => {
  const probes = new Map<string, Set<string>>();
  const resolve = createBaiduCdnResolver(async (path, ip) => {
    const paths = probes.get(ip) ?? new Set<string>();
    paths.add(path);
    probes.set(ip, paths);
    if (ip === "27.159.75.161" && paths.size === 2) throw new Error("second script failed");
  });
  let requests = 0;
  const args = await resolve({
    fetchCdnScript: async () => ++requests === 1 ? script() : new Response("<html>proxy</html>", {
      headers: { "content-type": "text/html" },
    }),
  });
  assert.deepEqual(args, ["--host-resolver-rules=MAP pic.rmb.bdstatic.com 61.147.237.35"]);
  assert.equal(probes.size, 2);
  for (const paths of probes.values()) assert.equal(paths.size, 2);
});

test("the first candidate to serve both files wins and outstanding probes are cancelled", async () => {
  for (const winner of ["27.159.75.161", "61.147.237.35"]) {
    const pending: AbortSignal[] = [];
    const resolve = createBaiduCdnResolver(async (_path, ip, signal) => {
      if (ip === winner) return;
      pending.push(signal);
      return new Promise<void>(() => {});
    });
    const args = await resolve({ fetchCdnScript: async () => { throw new Error("offline"); } });
    assert.deepEqual(args, [`--host-resolver-rules=MAP pic.rmb.bdstatic.com ${winner}`]);
    assert.equal(pending.length, 2);
    assert.ok(pending.every(signal => signal.aborted));
  }
});

test("two bounded timeouts leave the browser free to launch with default resolution", { timeout: 1_000 }, async () => {
  const signals: AbortSignal[] = [];
  const resolve = createBaiduCdnResolver((_path, _ip, signal) => {
    signals.push(signal);
    return new Promise<void>(() => {});
  }, 15);
  const messages: string[] = [];
  const args = await resolve({
    fetchCdnScript: (_url, init) => {
      signals.push(init.signal!);
      return new Promise<Response>(() => {});
    },
    onLog: message => messages.push(message),
  });
  assert.deepEqual(args, []);
  assert.equal(signals.length, 6);
  assert.ok(signals.every(signal => signal.aborted));
  assert.match(messages.join(" "), /保留默认解析继续启动/);
});
