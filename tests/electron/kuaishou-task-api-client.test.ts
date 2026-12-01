import assert from "node:assert/strict";
import test from "node:test";
import { RpaBackend } from "../../electron/platforms/shared/rpa-backend";
import { withAuthenticatedKuaishouReads } from "../../electron/platforms/kuaishou-drama/task-api-client";
import { loadKuaishouUploadedCovers } from "../../packages/kuaishou-drama-automation/src/api/cover-images";
import type { KuaishouDramaHttpClient } from "../../packages/kuaishou-drama-automation/src/api/http-client";

const config = { baseUrl: "https://backend.test", username: "test", password: "test" };
const cover = { version: 2, kind: "episode", url: "https://images.test/user-cover.jpg" };

for (const rejection of ["business", "http"] as const) {
  test(`authenticated cover reads refresh ${rejection} 401 without changing the task write transport`, async () => {
    let logins = 0;
    let reads = 0;
    const writes: unknown[] = [];
    const publicClient: KuaishouDramaHttpClient = {
      async get() { throw new Error("anonymous management read must not be used"); },
      async post(path, payload) { writes.push({ path, payload }); return { code: 0 } as never; },
    };
    const backend = new RpaBackend(config, (async (url, options) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/user/login") {
        logins++;
        return Response.json({ code: 0, data: { tokenName: "satoken", tokenValue: `session-${logins}` } });
      }
      reads++;
      assert.equal(options?.method, "GET");
      assert.equal(parsed.searchParams.get("dramaId"), "901");
      assert.equal((options?.headers as Record<string, string>).satoken, `session-${logins}`);
      if (reads === 1) return rejection === "http"
        ? new Response(null, { status: 401 })
        : Response.json({ code: 401 });
      return Response.json({ code: 0, data: { imagesJson: [cover] } });
    }) as typeof fetch);
    const client = withAuthenticatedKuaishouReads(publicClient, backend);
    assert.deepEqual(await loadKuaishouUploadedCovers(client, 901), [cover]);
    assert.equal(logins, 2);
    assert.equal(reads, 2);
    assert.equal(client.post, publicClient.post);
    await client.post("/rpa/claim", { accountTaskId: 7 });
    assert.deepEqual(writes, [{ path: "/rpa/claim", payload: { accountTaskId: 7 } }]);
  });
}

test("unrecoverable cover login failure still stops upload rather than discarding user overrides", async () => {
  const backend = new RpaBackend(config, (async url => String(url).endsWith("/user/login")
    ? Response.json({ code: 0, data: { tokenValue: "rejected-session" } })
    : Response.json({ code: 401, msg: "登录状态无效" })) as typeof fetch);
  const client = withAuthenticatedKuaishouReads({ async post() { throw new Error("no task mutation"); } }, backend);
  await assert.rejects(loadKuaishouUploadedCovers(client, 901), /KUAISHOU_DRAMA_COVER_IMAGES_FAILED/);
});
