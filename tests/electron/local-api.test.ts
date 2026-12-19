import assert from "node:assert/strict";
import { startMcpServer } from "@dramabridge/mcp-server";
import { createBaiduTools } from "../../electron/platforms/baidu-netdisk/mcp";
import { createServer, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { downloadResultAvailable } from "../../electron/platforms/baidu-netdisk/download-result-available";
import { LocalApiServer } from "../../electron/local-api/http-server";
import {
  ExternalDownloads,
  type ExternalDownloadTask,
  type ExternalDownloadTaskStore,
} from "../../electron/platforms/baidu-netdisk/external-downloads";
import {
  createExternalDownloadRoutes,
  postExternalDownloadCallback,
} from "../../electron/platforms/baidu-netdisk/external-download-routes";

const request = {
  requestId: "test-1",
  shareText: "https://pan.baidu.com/s/test?pwd=1234",
  resourceName: "测试短剧",
  episodeCount: 2,
  timeoutSeconds: 5,
};
const prefix = "/api/baidu-netdisk/downloads";
class MemoryTasks implements ExternalDownloadTaskStore {
  private tasks = new Map<string, ExternalDownloadTask>();
  list() {
    return [...this.tasks.values()].map((task) => structuredClone(task));
  }
  get(id: string) {
    const value = this.tasks.get(id);
    return value ? structuredClone(value) : undefined;
  }
  findRequest(id: string) {
    return this.list().find((task) => task.request.requestId === id);
  }
  save(task: ExternalDownloadTask) {
    this.tasks.set(task.taskId, structuredClone(task));
  }
}

test("LAN MCP discovers, deduplicates, controls and tracks Baidu downloads without exposing other tasks", async t => {
  const store = new MemoryTasks();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const actions: string[] = [];
  let attempts = 0;
  const queue = new ExternalDownloads(store, async input => {
    attempts++;
    started.resolve();
    await finish.promise;
    if (attempts === 1) throw Error("网络中断");
    return { localPath: "/materials/" + input.resourceName, episodeCount: 3 };
  });
  const register = createBaiduTools({
    manager: () => queue,
    status: async () => ({
      platform: "baidu-netdisk", isWindows: true, os: "win32", port: 1234, targetCount: 1,
      supported: true, ready: true, appRunning: true, cdpRunning: true, checkedAt: "", message: "就绪",
    }),
    progress: () => ({ percent: 35, transferredBytes: 35, totalBytes: 100, speedText: "1MB/s",
      nativeStatus: "下载中", localActivityAt: undefined, message: undefined }),
    control: async (_, action, check) => { check(); actions.push(action); },
  });
  // Same-machine requests to a LAN address would otherwise still be marked local.
  const server = await startMcpServer([s => register(s, { local: false })], 0);
  const endpoint = server.urls()[1] ?? server.urls()[0];
  t.after(async () => { finish.resolve(); queue.close(); await server.close(); });
  const call = async (name: string, args = {}) => {
    const response = await fetch(endpoint, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list",
        params: name ? { name, arguments: args } : {} }),
    });
    const reply = await response.json();
    assert.ok(reply.result, JSON.stringify(reply.error));
    return reply.result;
  };
  assert.equal((await call("")).tools.length, 5);
  assert.equal((await call("baidu_netdisk_status")).structuredContent.ready, true);
  const input = { resourceName: "测试剧", shareText: "链接：https://pan.baidu.com/s/test 提取码：Ab12" };
  for (const bad of [{ resourceName: "../test" }, { shareText: "https://pan.baidu.com/s/test" },
    { callbackUrl: "http://example.org" }, { shareText: input.shareText.repeat(2) }]) {
    assert.equal((await call("baidu_download", { ...input, ...bad })).isError, true);
  }
  assert.equal(store.list().length, 0);
  const submission = await call("baidu_download", input);
  assert.doesNotMatch(JSON.stringify(submission), /Ab12|pan\.baidu/);
  const { taskId } = submission.structuredContent;
  await started.promise;
  assert.equal(queue.get(taskId).request.inferEpisodeCount, true);
  const repeat = await call("baidu_download", { ...input, shareText: "https://pan.baidu.com/s/test?pwd=Ab12" });
  assert.equal(repeat.structuredContent.taskId, taskId);
  assert.equal(repeat.structuredContent.created, false);
  const status = async () => (await call("baidu_download_status", { taskId })).structuredContent;
  assert.equal((await status()).progress.percent, 35);
  for (const action of ["pause", "resume"]) await call("baidu_download_control", { taskId, action });
  assert.deepEqual(actions, ["pause", "resume"]);
  finish.resolve();
  assert.equal((await queue.wait(taskId)).status, "failed");
  assert.equal((await call("baidu_download_control", { taskId, action: "retry" })).structuredContent.attempt, 2);
  assert.equal((await queue.wait(taskId)).status, "completed");
  assert.equal((await status()).result.localPath, "/materials/测试剧");
  const other = queue.submit({ ...request, requestId: "mcp:baidu:fake" }).task;
  assert.equal((await call("baidu_download_status", { taskId: other.taskId })).isError, true);
  assert.equal((await call("baidu_download_list")).structuredContent.tasks.length, 1);
  const local = await startMcpServer([register], 0);
  t.after(() => local.close());
  const response = await fetch(local.urls()[0], {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const reply = await response.json();
  assert.equal(reply.result.tools.length, 5);
});

test("cleaned completed downloads automatically requeue once and keep their original task identity", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "redownload-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  let attempts = 0;
  const manager = new ExternalDownloads(
    new MemoryTasks(),
    async () => {
      attempts++;
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "1.mp4"), "episode 1");
      await writeFile(path.join(source, "2.mp4"), "episode 2");
      return { localPath: source, episodeCount: 2 };
    },
    undefined,
    1000,
    downloadResultAvailable,
  );
  t.after(() => manager.close());
  const first = manager.submit(request).task;
  await until(() => manager.get(first.taskId).status === "completed");
  assert.equal(manager.getAvailable(first.taskId).attempt, 1);
  assert.equal(manager.submit(request).task.attempt, 1);
  assert.equal(attempts, 1);
  await rm(source, { recursive: true });
  const restarted = manager.getAvailable(first.taskId);
  assert.equal(restarted.taskId, first.taskId);
  assert.equal(restarted.attempt, 2);
  assert.notEqual(restarted.status, "completed");
  manager.getAvailable(first.taskId);
  manager.submit(request);
  await until(() => manager.get(first.taskId).status === "completed");
  assert.equal(attempts, 2);
  assert.equal(downloadResultAvailable(manager.get(first.taskId)), true);
  // An empty/incomplete directory also invalidates an old completed result.
  await rm(path.join(source, "2.mp4"));
  assert.equal(downloadResultAvailable(manager.get(first.taskId)), false);
  assert.equal(manager.retry(first.taskId).attempt, 3);
  await until(() => manager.get(first.taskId).status === "completed");
});
test("an invalid YouTube download cannot requeue on every read after cleanup", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "redownload-incomplete-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "1.mkv");
  await writeFile(file, "episode");
  const manager = new ExternalDownloads(new MemoryTasks(), async () => ({ localPath: root, episodeCount: 2 }),
    undefined, 1000, downloadResultAvailable);
  t.after(() => manager.close());
  const { taskId } = manager.submit(request, "youtube-drama").task;
  await until(() => manager.get(taskId).status === "failed");
  for (let i = 0; i < 4; i++) {
    const task = manager.getAvailable(taskId);
    assert.match(task.error!.message, /download-result-missing/);
    assert.equal(task.attempt, 1);
  }
  await writeFile(path.join(root, "2.mp4"), "episode");
  assert.equal(manager.retry(taskId).attempt, 2);
  await until(() => manager.getAvailable(taskId).status === "completed");
});

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await close(server);
  return port;
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 3_000;
  while (!check() && Date.now() < deadline) await delay(5);
  assert.ok(check(), "condition should settle");
}
async function fixture(manager: ExternalDownloads) {
  const port = await freePort();
  const server = new LocalApiServer(
    createExternalDownloadRoutes({
      manager: () => manager,
      status: async () => ({ ready: true }),
      start: async () => ({ ready: true }),
      control: async (_task, action) => ({ action }),
      progress: () => ({ percent: 50 }),
    }),
  );
  await server.configure({ enabled: true, port });
  const call = (url: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${url}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return {
    server,
    port,
    call,
    close: async () => {
      await server.close();
      manager.close();
    },
  };
}

test("Express API accepts unauthenticated local requests and validates /api prefix and JSON without downloading", async () => {
  let downloads = 0;
  const manager = new ExternalDownloads(new MemoryTasks(), async () => {
    downloads++;
  });
  const api = await fixture(manager);
  try {
    assert.equal((await api.call("/api/health")).status, 200);
    assert.equal(
      (await api.call("/api/health", undefined, { Origin: "https://example.test" })).status,
      403,
    );
    assert.equal((await api.call("/health")).status, 404);
    assert.equal((await api.call(prefix, {}, { "Content-Type": "text/plain" })).status, 415);
    const malformed = await fetch(`http://127.0.0.1:${api.port}${prefix}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error.code, "INVALID_JSON");
    assert.equal((await api.call(prefix, { payload: "a".repeat(70_000) })).status, 413);
    assert.equal((await api.call(prefix, { ...request, resourceName: "../other" })).status, 400);
    assert.equal((await api.call(prefix, { ...request, callbackUrl: "invalid" })).status, 400);
    assert.equal((await api.call(prefix, { ...request, timeoutSeconds: 0 })).status, 400);
    assert.equal(
      (await api.call(prefix, { ...request, shareText: "https://pan.baidu.com/s/test" })).status,
      400,
    );
    assert.equal(downloads, 0);
  } finally {
    await api.close();
  }
});

test("submits once, delivers a JSON callback, and reuses identical requestIds", async () => {
  let downloads = 0;
  const events: Record<string, unknown>[] = [];
  const callback = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    assert.equal(req.headers["x-dramabridge-signature"], undefined);
    assert.equal(req.headers.authorization, undefined);
    events.push(JSON.parse(body));
    res.writeHead(200).end();
  });
  const callbackPort = await listen(callback);
  const store = new MemoryTasks();
  const manager = new ExternalDownloads(
    store,
    async () => {
      downloads++;
      return { localPath: "D:\\materials\\测试短剧" };
    },
    postExternalDownloadCallback,
    5,
  );
  const api = await fixture(manager);
  try {
    const body = { ...request, callbackUrl: `http://127.0.0.1:${callbackPort}/done` };
    const response = await api.call(prefix, body);
    assert.equal(response.status, 202);
    const taskId = (await response.json()).data.taskId;
    await until(() => store.get(taskId)?.callback?.status === "delivered");
    const duplicate = await api.call(prefix, body);
    assert.equal((await duplicate.json()).data.taskId, taskId);
    assert.equal(downloads, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.event, "download.completed");
    assert.equal(events[0]!.requestId, request.requestId);
    assert.equal((await api.call(prefix, { ...body, episodeCount: 3 })).status, 409);
    assert.equal((await api.call(`${prefix}/${taskId}`)).status, 200);
  } finally {
    await api.close();
    await close(callback);
  }
});

test("per-call timeout returns HTTP 504, aborts work and cannot become success after late completion", async () => {
  let complete!: () => void;
  let signal: AbortSignal | undefined;
  const store = new MemoryTasks();
  const events: string[] = [];
  const manager = new ExternalDownloads(
    store,
    async (_request, value) => {
      signal = value;
      await new Promise<void>((resolve) => {
        complete = resolve;
      });
      return { done: true };
    },
    async (task) => {
      events.push(task.status);
    },
  );
  const api = await fixture(manager);
  try {
    const response = await api.call(`${prefix}?wait=true`, {
      ...request,
      timeoutSeconds: 0.05,
      callbackUrl: "http://127.0.0.1:1234/done",
    });
    assert.equal(response.status, 504);
    const task = (await response.json()).data;
    assert.equal(task.status, "timed_out");
    assert.equal(task.error.code, "DOWNLOAD_TIMEOUT");
    assert.equal(signal?.aborted, true);
    complete();
    await delay(20);
    assert.equal(store.get(task.taskId)?.status, "timed_out");
    assert.deepEqual(events, ["timed_out"]);
  } finally {
    await api.close();
  }
});

test("timeout includes queue time and never starts an expired queued task", async () => {
  let complete!: () => void;
  const started: string[] = [];
  const manager = new ExternalDownloads(new MemoryTasks(), async (value) => {
    started.push(value.requestId);
    await new Promise<void>((resolve) => {
      complete = resolve;
    });
  });
  const api = await fixture(manager);
  try {
    await api.call(prefix, request);
    const response = await api.call(`${prefix}?wait=true`, {
      ...request,
      requestId: "second",
      timeoutSeconds: 0.03,
    });
    assert.equal(response.status, 504);
    complete();
    await delay(10);
    assert.deepEqual(started, ["test-1"]);
  } finally {
    await api.close();
  }
});

test("callback failures retry delivery three times without redownloading or changing download success", async () => {
  let downloads = 0;
  let deliveries = 0;
  const store = new MemoryTasks();
  const manager = new ExternalDownloads(
    store,
    async () => {
      downloads++;
      return { ok: true };
    },
    async () => {
      deliveries++;
      throw new Error("callback offline");
    },
    5,
  );
  try {
    const { task } = manager.submit({ ...request, callbackUrl: "http://127.0.0.1:1234/done" });
    await until(() => store.get(task.taskId)?.callback?.status === "failed");
    assert.equal(deliveries, 3);
    assert.equal(downloads, 1);
    assert.equal(manager.get(task.taskId).status, "completed");
  } finally {
    manager.close();
  }
});

test("restart marks unfinished work interrupted and retains completed jobs and idempotency", async () => {
  const store = new MemoryTasks();
  const first = new ExternalDownloads(store, async () => new Promise(() => {}));
  const { task } = first.submit(request);
  first.close();
  let restartedDownloads = 0;
  const restarted = new ExternalDownloads(store, async () => {
    restartedDownloads++;
    return { ok: true };
  });
  try {
    assert.equal(restarted.submit(request).created, false);
    assert.equal(restarted.get(task.taskId).status, "interrupted");
    restarted.retry(task.taskId);
    await until(() => restarted.get(task.taskId).status === "completed");
    assert.equal(restartedDownloads, 1);
    assert.equal(restarted.submit(request).task.status, "completed");
  } finally {
    restarted.close();
  }
});

test("explicit retry gets a new callback event identity and cannot be deduplicated as the previous failure", async () => {
  let downloads = 0;
  const events: string[] = [];
  const store = new MemoryTasks();
  const manager = new ExternalDownloads(
    store,
    async () => {
      if (++downloads === 1) throw new Error("first attempt failed");
      return { ok: true };
    },
    async (task) => {
      events.push(`${task.taskId}:${task.attempt}:${task.status}`);
    },
  );
  try {
    const { task } = manager.submit({ ...request, callbackUrl: "http://127.0.0.1:1234/done" });
    await until(() => store.get(task.taskId)?.callback?.status === "delivered");
    manager.retry(task.taskId);
    await until(() => events.length === 2);
    assert.deepEqual(events, [`${task.taskId}:1:failed`, `${task.taskId}:2:completed`]);
  } finally {
    manager.close();
  }
});

test("switching off closes HTTP waiters but existing download continues and can be queried after reenabling", async () => {
  let complete!: () => void;
  const store = new MemoryTasks();
  const manager = new ExternalDownloads(
    store,
    async () =>
      new Promise((resolve) => {
        complete = () => resolve({ ok: true });
      }),
  );
  const api = await fixture(manager);
  try {
    const waiting = api.call(`${prefix}?wait=true`, request);
    await until(() => Boolean(complete));
    await api.server.close();
    assert.equal((await waiting).status, 503);
    assert.equal(api.server.status().running, false);
    complete();
    await until(() => store.list()[0]?.status === "completed");
    await api.server.configure({ enabled: true, port: api.port });
    const response = await api.call(`${prefix}/${store.list()[0]!.taskId}`);
    assert.equal((await response.json()).data.status, "completed");
  } finally {
    await api.close();
  }
});

test("a port conflict preserves the running server and port changes take effect immediately", async () => {
  const manager = new ExternalDownloads(new MemoryTasks(), async () => {});
  const api = await fixture(manager);
  const occupied = createServer();
  const occupiedPort = await listen(occupied);
  try {
    await assert.rejects(
      api.server.configure({ enabled: true, port: occupiedPort }),
      /端口.*已被占用/u,
    );
    assert.equal((await api.call("/api/health")).status, 200);
    const newPort = await freePort();
    await api.server.configure({ enabled: true, port: newPort });
    await assert.rejects(api.call("/api/health"));
    assert.equal((await fetch(`http://127.0.0.1:${newPort}/api/health`)).status, 200);
  } finally {
    await api.close();
    await close(occupied);
  }
});

test("desktop YouTube download origin survives task retries and manager restarts", async () => {
  const store = new MemoryTasks();
  const origins: (string | undefined)[] = [];
  let first = true;
  const manager = new ExternalDownloads(store, async (_request, _signal, origin) => {
    origins.push(origin);
    if (first) {
      first = false;
      throw new Error("temporary failure");
    }
    return { localPath: "global-materials/drama" };
  });
  const submitted = manager.submit(request, "youtube-drama");
  await until(() => manager.get(submitted.task.taskId).status === "failed");
  manager.retry(submitted.task.taskId);
  await until(() => manager.get(submitted.task.taskId).status === "completed");
  assert.deepEqual(origins, ["youtube-drama", "youtube-drama"]);
  manager.close();
  const restarted = new ExternalDownloads(store, async () => {});
  assert.equal(restarted.get(submitted.task.taskId).requesterPlatform, "youtube-drama");
  restarted.close();
});

test("only trusted bridge metadata selects YouTube material placement", async () => {
  const manager = new ExternalDownloads(new MemoryTasks(), async () => ({}));
  assert.throws(
    () => manager.submit({ ...request, requesterPlatform: "youtube-drama" }),
    /requesterPlatform|Unrecognized|未知|参数/,
  );
  const handler = createExternalDownloadRoutes({
    manager: () => manager,
    status: async () => ({}),
    start: async () => ({}),
    control: async () => ({}),
    progress: () => ({}),
  });
  const response = await handler({
    method: "POST",
    url: new URL("http://localhost" + prefix),
    body: request,
    signal: new AbortController().signal,
    requesterPlatform: "youtube-drama",
  });
  const taskId = (response.data as { taskId: string }).taskId;
  assert.equal(manager.get(taskId).requesterPlatform, "youtube-drama");
  assert.throws(() => manager.submit(request), /相同 requestId/);
  manager.close();
});

test("a queued native control cannot run after the bridge expires or its download finishes", async t => {
  let release!: () => void;
  const transfer = new Promise<void>(resolve => { release = resolve; });
  const manager = new ExternalDownloads(new MemoryTasks(), async () => { await transfer; return {}; });
  t.after(() => { release(); manager.close(); });
  const task = manager.submit(request, "youtube-drama").task;
  await until(() => manager.get(task.taskId).status === "running");
  const pending: Array<() => void> = [];
  const handler = createExternalDownloadRoutes({
    manager: () => manager, status: async () => ({}), start: async () => ({}), progress: () => ({}),
    control: async (_task, _action, assertCurrent) => { pending.push(assertCurrent); return true; },
  });
  const controller = new AbortController();
  for (const action of ["resume", "pause"]) {
    await handler({method: "POST", url: new URL(`http://localhost${prefix}/${task.taskId}/${action}`),
      body: {}, signal: action === "resume" ? controller.signal : new AbortController().signal});
  }
  pending[0]();
  controller.abort();
  assert.throws(pending[0], { name: "AbortError" });
  release();
  await until(() => manager.get(task.taskId).status === "completed");
  assert.throws(pending[1], { code: "TASK_NOT_RUNNING" });
});

test("five download slots refill immediately while the other four downloads are still running", async (t) => {
  const entered: string[] = [];
  const release = new Map<string, () => void>();
  const manager = new ExternalDownloads(
    new MemoryTasks(),
    async (value) => {
      entered.push(value.resourceName);
      await new Promise<void>((resolve) => release.set(value.resourceName, resolve));
      return {};
    },
    undefined,
    1000,
    () => true,
    5,
  );
  t.after(() => {
    for (const done of release.values()) done();
    manager.close();
  });
  const tasks = Array.from(
    { length: 6 },
    (_, i) =>
      manager.submit({
        ...request,
        requestId: `parallel-${i}`,
        resourceName: `parallel-${i}`,
      }).task,
  );
  await until(() => entered.length === 5);
  assert.deepEqual(entered, ["parallel-0", "parallel-1", "parallel-2", "parallel-3", "parallel-4"]);
  release.get("parallel-0")!();
  await until(() => entered.length === 6);
  assert.equal(manager.get(tasks[1].taskId).status, "running");
  assert.equal(entered[5], "parallel-5");
  for (let i = 1; i < 6; i++) {
    await until(() => release.has(`parallel-${i}`));
    release.get(`parallel-${i}`)!();
  }
  await until(() => tasks.every((task) => manager.get(task.taskId).status === "completed"));
});

test("timed out native work keeps its permit until cleanup and cannot overlap an explicit retry", async (t) => {
  let finishOld!: () => void;
  let oldSignal!: AbortSignal;
  const started: string[] = [];
  const manager = new ExternalDownloads(new MemoryTasks(), async (value, signal) => {
    started.push(value.requestId);
    if (value.requestId === "old") {
      oldSignal = signal;
      await new Promise<void>((resolve) => {
        finishOld = resolve;
      });
    }
    return {};
  });
  t.after(() => {
    finishOld?.();
    manager.close();
  });
  const old = manager.submit({ ...request, requestId: "old", timeoutSeconds: 0.05 }).task;
  const next = manager.submit({ ...request, requestId: "next" }).task;
  const expired = await manager.wait(old.taskId);
  assert.equal(expired.status, "timed_out");
  assert.equal(oldSignal.aborted, true);
  assert.throws(() => manager.retry(old.taskId), { code: "TASK_STOPPING" });
  await delay(20);
  assert.deepEqual(started, ["old"]);
  assert.equal(manager.get(next.taskId).status, "queued");
  finishOld();
  await until(() => manager.get(next.taskId).status === "completed");
  assert.deepEqual(started, ["old", "next"]);
  assert.equal(manager.get(old.taskId).status, "timed_out");
});

test("a synchronous download failure releases the Effect permit for the next task", async (t) => {
  let count = 0;
  const manager = new ExternalDownloads(new MemoryTasks(), () => {
    if (++count === 1) throw new Error("native submission failed");
    return Promise.resolve({ done: true });
  });
  t.after(() => manager.close());
  const first = manager.submit({ ...request, requestId: "sync-failure" }).task;
  const second = manager.submit({ ...request, requestId: "after-failure" }).task;
  assert.equal((await manager.wait(first.taskId)).status, "failed");
  assert.equal((await manager.wait(second.taskId)).status, "completed");
  assert.equal(count, 2);
});

test("closing the manager aborts active work and never starts queued work", async (t) => {
  const started: string[] = [];
  let activeSignal!: AbortSignal;
  const manager = new ExternalDownloads(new MemoryTasks(), async (value, signal) => {
    started.push(value.requestId);
    activeSignal = signal;
    await new Promise<void>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  });
  t.after(() => manager.close());
  const first = manager.submit(request).task;
  const second = manager.submit({ ...request, requestId: "queued-close" }).task;
  await until(() => started.length === 1);
  const waiter = manager.wait(second.taskId);
  manager.close();
  assert.equal((await waiter).status, "interrupted");
  await delay(20);
  assert.equal(activeSignal.aborted, true);
  assert.equal(manager.get(first.taskId).status, "interrupted");
  assert.deepEqual(started, [request.requestId]);
});

test("closing cancels callback backoff and in-flight callback signals", async (t) => {
  let sends = 0;
  let callbackSignal!: AbortSignal;
  const manager = new ExternalDownloads(
    new MemoryTasks(),
    async () => ({}),
    async (_task, signal) => {
      sends++;
      callbackSignal = signal;
      await new Promise<void>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    },
    5,
  );
  t.after(() => manager.close());
  const task = manager.submit({ ...request, callbackUrl: "http://127.0.0.1:1234/done" }).task;
  await until(() => sends === 1);
  manager.close();
  await until(() => callbackSignal.aborted);
  assert.equal(manager.get(task.taskId).callback?.status, "pending");
  assert.equal(sends, 1);

  let failures = 0;
  const waiting = new ExternalDownloads(
    new MemoryTasks(),
    async () => ({}),
    async () => {
      failures++;
      throw new Error("offline");
    },
    50,
  );
  t.after(() => waiting.close());
  const queued = waiting.submit({ ...request, callbackUrl: "http://127.0.0.1:1234/done" }).task;
  await until(() => waiting.get(queued.taskId).callback?.attempts === 1);
  waiting.close();
  await delay(100);
  assert.equal(failures, 1);
});

test("a late callback from an old download attempt cannot overwrite the retry callback", async (t) => {
  let downloads = 0;
  let finishOld!: () => void;
  const events: number[] = [];
  const manager = new ExternalDownloads(
    new MemoryTasks(),
    async () => {
      if (++downloads === 1) throw new Error("first attempt fails");
      return {};
    },
    async (task) => {
      events.push(task.attempt);
      if (task.attempt === 1)
        await new Promise<void>((resolve) => {
          finishOld = resolve;
        });
    },
  );
  t.after(() => {
    finishOld?.();
    manager.close();
  });
  const first = manager.submit({ ...request, callbackUrl: "http://127.0.0.1:1234/done" }).task;
  await until(() => events.length === 1);
  await delay(10);
  manager.retry(first.taskId);
  await until(
    () =>
      manager.get(first.taskId).attempt === 2 &&
      manager.get(first.taskId).callback?.status === "delivered",
  );
  finishOld();
  await delay(20);
  assert.equal(manager.get(first.taskId).attempt, 2);
  assert.equal(manager.get(first.taskId).callback?.status, "delivered");
  assert.equal(manager.get(first.taskId).callback?.attempts, 1);
  assert.deepEqual(events, [1, 2]);
});

test("invalid concurrency is rejected instead of leaving downloads queued forever", () => {
  for (const count of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(
      () =>
        new ExternalDownloads(
          new MemoryTasks(),
          async () => ({}),
          undefined,
          5,
          () => true,
          count,
        ),
      RangeError,
    );
  }
});
