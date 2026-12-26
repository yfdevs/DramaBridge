import test from "node:test";
import assert from "node:assert/strict";
import { startMcpServer } from "@dramabridge/mcp-server";
import { createYoutubeTools } from "../../electron/platforms/youtube-drama/mcp";
import { existsSync } from "node:fs";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("YouTube MCP exposes 30 callable tools, limits writes to eligible IDs and keeps private data local", async (t) => {
  const secret = "PRIVATE_EXAMPLE";
  const states = ["failed", "completed", "queued", "paused", "cancelled", "uploading"];
  const tasks = states.map((status, i) => ({
    id: String(i + 1),
    status,
    logs: secret,
    local_path: secret,
    updated: "2024-01-01T00:00:00Z",
    retry_at: status === "queued" ? "2025-01-01T00:00:00Z" : null,
    payload: { resourceName: "短剧", shareText: secret, mode: "episodes", episodeCount: 2 },
    progress:
      status === "failed"
        ? {
            failure: {
              code: "TEST",
              title: "失败",
              reason: "原因",
              action: "修复",
              detail: secret,
            },
          }
        : {},
    result: {
      episodes: [{ index: 1, source: secret, videoUrl: "https://youtu.be/abcdefghijk" }],
      videoUrls: ["https://youtu.be/abcdefghijk", "https://example.org/" + secret],
    },
  }));
  tasks.push({ ...tasks[0], id: "7", result: { episodes: [], videoUrls: [] } });
  const posts: string[] = [];
  const created: Record<string, unknown>[] = [];
  let running = true;
  const server = await startMcpServer(
    [
      createYoutubeTools(
        async (route, body) => {
          if (route === "/api/tasks" && body) {
            created.push(body);
            return { ...tasks[2], payload: body };
          }
          if (route === "/api/tasks") return { tasks, settings: { paused: false, proxy: secret } };
          if (route === "/api/accounts")
            return {
              accounts: [
                {
                  id: "default",
                  name: "频道",
                  authorized: true,
                  browser: { googleAccount: secret },
                },
                { id: "a".repeat(32), name: "浏览器", authorized: true, uploadMethod: "browser" },
              ],
            };
          const [, , , id, action] = route.split("/");
          const task = tasks.find((item) => item.id === id);
          if (!task) throw Error(secret);
          if (!body) return task;
          posts.push(route);
          return {
            ...task,
            status: action === "pause" ? "paused" : action === "cancel" ? "cancelled" : "queued",
          };
        },
        () => ({ running, logDir: secret }),
      ),
    ],
    0,
  );
  t.after(() => server.close());
  async function rpc(method: string, params: object = {}) {
    const response = await fetch(server.urls()[0], {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const data = await response.json();
    assert.ok(!JSON.stringify(data).includes(secret));
    return data.result ?? { isError: true };
  }
  const call = (name: string, args: object) =>
    rpc("tools/call", { name: "youtube_" + name, arguments: args });
  const { tools } = await rpc("tools/list");
  assert.equal(tools.length, 30);
  const reads = tools.filter(
    (tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint,
  );
  assert.equal(reads.length, 20);
  for (const tool of reads) {
    const fields = tool.inputSchema.properties;
    const args = fields.taskId ? { taskId: "1" } : fields.taskIds ? { taskIds: ["1", "2"] } : {};
    const result = await rpc("tools/call", { name: tool.name, arguments: args });
    assert.ok(result.structuredContent && !result.isError, tool.name + JSON.stringify(result));
  }
  const input = {
    resourceName: "新剧",
    accountId: "default",
    shareText: "https://pan.baidu.com/s/" + secret,
    confirmed: true,
  };
  for (const args of [
    { confirmed: false },
    { resourceName: "短剧", mode: "episodes" },
    { shareText: "invalid" },
    { compress: true },
    { accountId: "b".repeat(32) },
    { rightsManagement: true },
    { accountId: "a".repeat(32), privacy: "public" },
  ]) {
    assert.ok((await call("create_task", { ...input, ...args })).isError);
  }
  assert.equal(created.length, 0);
  assert.equal((await call("create_task", input)).structuredContent.taskId, "3");
  assert.equal(created[0].privacy, "private");
  assert.equal(created[0].uploadMethod, "api");
  assert.equal(created[0].shareText, input.shareText);
  assert.ok(!("confirmed" in created[0]));
  const browser = await call("create_task", {
    ...input,
    accountId: "a".repeat(32),
    mode: "episodes_mute",
    compress: true,
  });
  assert.equal(browser.structuredContent.status, "queued");
  assert.equal(created[1].uploadMethod, "browser");
  assert.equal(created[1].mode, "episodes_mute");
  assert.equal((await call("list_failed_tasks", { code: "TEST" })).structuredContent.total, 2);
  assert.equal((await call("pending_retries", {})).structuredContent.items[0].taskId, "3");
  assert.equal((await call("video_links", { taskId: "1" })).structuredContent.total, 1);
  assert.equal((await call("list_tasks", { limit: 2 })).structuredContent.nextOffset, 2);
  assert.equal(
    (await call("preview_retry", { taskIds: ["1", "2"] })).structuredContent.items[1].eligible,
    false,
  );
  for (const args of [
    { taskId: "1" },
    { taskId: "../", confirmed: true },
    { taskId: "1", confirmed: true, extra: 1 },
  ]) {
    assert.ok((await call("retry_failed", args)).isError);
  }
  assert.equal(
    (await call("retry_failed", { taskId: "1", confirmed: true })).structuredContent.items[0]
      .skipped,
    true,
  );
  running = false;
  assert.equal(
    (await call("retry_failed", { taskId: "1", confirmed: true })).structuredContent.applied,
    0,
  );
  running = true;
  assert.deepEqual(posts, []);
  const mixed = await call("retry_failed_batch", {
    taskIds: ["1", "2", "3", "4", "5", "6", "7", "7"],
    confirmed: true,
  });
  assert.equal(mixed.structuredContent.applied, 1);
  assert.deepEqual(posts.splice(0), ["/api/tasks/7/retry"]);
  for (const [name, id, action] of [
    ["retry_failed", "1", "retry"],
    ["retry_cancelled", "5", "retry"],
    ["pause_task", "6", "pause"],
    ["resume_task", "4", "resume"],
    ["cancel_task", "3", "cancel"],
  ]) {
    const review = action === "retry" ? { uploadReviewed: true } : {};
    const single = await call(name, { taskId: id, confirmed: true, ...review });
    assert.equal(single.structuredContent.applied, 1);
    assert.deepEqual(posts.splice(0), ["/api/tasks/" + id + "/" + action]);
    if (name === "retry_cancelled") continue;
    const batch = await call(name + "_batch", {
      taskIds: ["9", "2", id, id, "5"],
      ...review,
      confirmed: true,
    });
    assert.equal(batch.structuredContent.applied, 1);
    assert.equal(batch.structuredContent.items.length, 4);
    assert.deepEqual(posts.splice(0), ["/api/tasks/" + id + "/" + action]);
  }
});

test(
  "built desktop registers all YouTube MCP tools and reads the offline queue",
  {
    skip: !existsSync(desktopEntry),
    timeout: 60000,
  },
  async (t) => {
    const { launch } = await isolatedDesktop(t);
    const app = await launch();
    try {
      const page = await app.firstWindow();
      await page.waitForSelector(".app-workspace");
      const { urls } = await page.evaluate(() =>
        (window as unknown as IpcWindow).ipcRenderer.invoke("app:mcp:status"),
      );
      async function rpc(method: string, params: object = {}) {
        const response = await fetch(urls[0], {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        return (await response.json()).result;
      }
      const { tools } = await rpc("tools/list");
      assert.equal(
        tools.filter((item: { name: string }) => item.name.startsWith("youtube_")).length,
        30,
      );
      const result = await rpc("tools/call", { name: "youtube_queue_summary", arguments: {} });
      assert.equal(result.structuredContent.running, false);
      assert.equal(result.structuredContent.total, 0);
    } finally {
      await app.close();
    }
  },
);
