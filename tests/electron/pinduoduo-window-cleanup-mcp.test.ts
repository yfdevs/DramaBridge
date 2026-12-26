import assert from "node:assert/strict";
import test from "node:test";
import { startMcpServer } from "@dramabridge/mcp-server";
import { createPddTools } from "../../electron/platforms/pinduoduo-drama/mcp";

test("browser visibility remains available during an AI repair job and cleanup requires an explicit current preview", async t => {
  let finish!: () => void;
  const active = new Promise<void>(resolve => { finish = resolve; });
  const calls: Record<string, unknown>[] = [];
  const server = await startMcpServer([createPddTools(async request => {
    calls.push(request);
    if (request.action === "next") { await active; return {}; }
    if (request.action === "browser_visibility") return { running: true, visible: request.visible ?? true };
    return { preview: !request.confirmed, count: 3, revision: "b".repeat(64) };
  })], 0);
  t.after(() => { finish(); return server.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await fetch(server.urls()[0], { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return (await response.json()).result;
  };
  const target = { accountKey: "a".repeat(64), uid: "123", topic: "7" };
  const job = await call("pdd_next_repair", { accountKey: target.accountKey });
  assert.equal(job.structuredContent.state, "running");
  const other = await call("pdd_next_repair", { accountKey: "b".repeat(64) });
  assert.equal(other.structuredContent.state, "running");
  assert.notEqual(other.structuredContent.jobId, job.structuredContent.jobId);
  assert.equal((await call("pdd_accounts", {})).isError, undefined);
  assert.equal(calls.at(-1)?.action, "accounts");
  const visibility = await call("pdd_browser_visibility", { accountKey: target.accountKey, visible: false });
  assert.equal(visibility.structuredContent.visible, false);
  assert.equal((await call("pdd_browser_visibility", { accountKey: target.accountKey, visible: "false" })).isError, true);
  finish();
  for (let n = 0; n < 10; n++) {
    const status = await call("pdd_job", { jobId: job.structuredContent.jobId });
    if (status.structuredContent.state === "completed") break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const preview = await call("pdd_cleanup_completed_drama", target);
  assert.equal(preview.structuredContent.preview, true);
  assert.equal(calls.at(-1)?.confirmed, undefined);
  await call("pdd_cleanup_completed_drama", { ...target, confirmed: true, revision: preview.structuredContent.revision });
  assert.deepEqual(calls.at(-1), { ...target, action: "cleanup_completed", confirmed: true, revision: "b".repeat(64) });
});
