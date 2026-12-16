import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";
import { getBaiduNetdiskDownloadTaskStatus } from "../../src/workflows/download-baidu-folder.js";
import { assertBaiduNativeDownloaderReady } from "../../src/infrastructure/native-downloader.js";
import { getTargets } from "../../src/infrastructure/cdp.js";
import { getNativeDownloadTask } from "../../src/infrastructure/native-task-read.js";

test("five live monitors share a fresh list, switch core windows and never require Runtime.enable", async t => {
  let offline = false, active = "secondary", reads = 0, bytes = 10;
  const methods: string[] = [], windows: string[] = [];
  const server = createServer((request, response) => {
    const port = (server.address() as { port: number }).port;
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/json/version") return response.end(JSON.stringify({ "User-Agent": "BaiduNetdisk" }));
    response.end(JSON.stringify(["workspace", "primary", "secondary"].map(id => ({
      id, type: "page", title: "", url: "file:///core.asar/index.html#/" + id,
      webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/" + id,
    }))));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket, request) => socket.on("message", data => {
    const { method, params, id } = JSON.parse(data.toString());
    methods.push(method);
    const target = request.url!.slice(1);
    windows.push(target);
    if (method !== "Runtime.evaluate") return socket.terminate();
    // Reproduce a window that accepts the connection but never answers the command.
    if (windows.length === 1) return;
    if (offline || target !== active) return socket.terminate();
    let value: unknown = { ready: true };
    if (params.expression.includes("compileFunction")) {
      reads++;
      value = { errorNo: 0, count: 5, json: {history_items: [
        {is_download: "1", trans_id: "old", local_path: "/cache/cleaned/episode.mp4"},
      ]}, items: { tasks: Array.from({length:5}, (_, i) => ({
        name: "episode.mp4", local_path: "/cache/task" + i + "/episode.mp4",
        size: 100, finish_size: bytes + i, status: "downloading",
      })) } };
    }
    socket.send(JSON.stringify({ id, result: { result: { value } } }));
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const port = (server.address() as {port:number}).port;
  const health = async () => assertBaiduNativeDownloaderReady(port, await getTargets(port));
  const poll = () => Promise.all(Array.from({length:5}, (_, i) =>
    getBaiduNetdiskDownloadTaskStatus({port, targetName:"episode.mp4", expectedDownloadRoot:"/cache/task" + i})));
  await health();
  assert.deepEqual(windows, ["primary", "secondary"]);
  assert.deepEqual((await poll()).map(item => item.finishSize), [10,11,12,13,14]);
  assert.equal(reads, 1);
  assert.equal(windows.at(-1), "secondary");
  bytes = 40;
  active = "primary";
  assert.deepEqual((await poll()).map(item => item.finishSize), [40,41,42,43,44]);
  assert.equal(reads, 2);
  assert.deepEqual(windows.slice(-2), ["secondary","primary"]);
  await health();
  assert.equal(windows.at(-1), "primary");
  offline = true;
  await assert.rejects(poll(), /CDP 页面已关闭/);
  await assert.rejects(health(), /CDP 页面已关闭/);
  offline = false;
  bytes = 70;
  assert.deepEqual((await poll()).map(item => item.finishSize), [70,71,72,73,74]);
  assert.equal(reads, 3);
  await Promise.all([poll(), getNativeDownloadTask(port, "episode.mp4")]);
  assert.equal(reads, 5, "pre-submit checks never reuse a polling snapshot");
  for (const targetNames of [undefined, ["episode.mp4", "second.mp4"]]) {
    const status = await getBaiduNetdiskDownloadTaskStatus({
      port, targetName:"episode.mp4", expectedDownloadRoot:"/cache/cleaned", targetNames,
    });
    assert.equal(status.found, false, "a matching download history item is not a live transfer");
    assert.equal(status.completed, false);
    assert.match(status.status!, /历史记录/);
    assert.equal(status.localPath, targetNames ? "/cache/cleaned" : "/cache/cleaned/episode.mp4");
  }
  assert.deepEqual([...new Set(methods)], ["Runtime.evaluate"]);
  assert.ok(!windows.includes("workspace"));
});
