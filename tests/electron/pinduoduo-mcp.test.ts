import assert from "node:assert/strict";
import test from "node:test";
import { startMcpServer } from "@dramabridge/mcp-server";
import { createPddTools } from "../../electron/platforms/pinduoduo-drama/mcp";

test("PDD limits writes to explicit, validated episode requests and tracks jobs across requests", async (t) => {
  const calls: unknown[] = [];
  const server = await startMcpServer(
    [
      createPddTools(async (request) => {
        calls.push(request);
        if (request.action === "handoff") return { handedOff: true, stage: "pending_upload" };
        return { stage: "accepted", newId: "94" };
      }),
    ],
    0,
  );
  t.after(() => server.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await fetch(server.urls()[0], {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: name ? "tools/call" : "tools/list",
        params: name ? { name, arguments: args } : {},
      }),
    });
    const reply = await response.json();
    assert.ok(reply.result, JSON.stringify(reply.error));
    return reply.result;
  };
  const input = { uid: "12", accountKey: "a".repeat(64), topic: "23", feedId: "32", position: 1 };
  const tools = (await call("", {})).tools;
  const prepare = tools.find((tool: { name: string }) => tool.name === "pdd_prepare_drama");
  assert.equal(prepare.inputSchema.properties.editPlan.maxLength, 2000);
  assert.match(prepare.inputSchema.properties.position.description, /作品名称/);
  assert.match(
    tools.find((t: { name: string }) => t.name === "pdd_handoff_episode").description,
    /全部问题集/,
  );
  for (const editPlan of ["  ", "a".repeat(2001)]) {
    assert.equal((await call("pdd_prepare_drama", { ...input, editPlan })).isError, true);
  }
  const plan = { ...input, sha: "a".repeat(64), editPlan: "剪去第 2–4 秒重复镜头" };
  assert.equal((await call("pdd_record_edit_plan", { ...plan, editPlan: " " })).isError, true);
  assert.equal((await call("pdd_record_edit_plan", { ...plan, sha: "wrong" })).isError, true);
  await call("pdd_record_edit_plan", plan);
  assert.deepEqual(calls.splice(0), [{ ...plan, action: "record_plan" }]);
  const ranges = prepare.inputSchema.properties.keep.anyOf.find(
    (item: { type: string }) => item.type === "array",
  );
  assert.equal(ranges.items.items.type, "number");
  for (const keep of [[[1]], [[3, 2]], [[1, 2, 3]]]) {
    assert.equal((await call("pdd_prepare_drama", { ...input, keep })).isError, true);
  }
  const { accountKey, uid, topic } = input;
  const drama = { accountKey, uid, topic };
  const verify = tools.find((t: { name: string }) => t.name === "pdd_verify_uploads");
  assert.equal(verify.inputSchema.properties.members.maxItems, 50);
  assert.equal((await call("pdd_verify_uploads", {
    ...drama, members: [{ position: 2, feedId: "12", newId: "13" }],
  })).isError, true);
  assert.equal((await call("pdd_create_repair_task", { ...drama, positions: [0] })).isError, true);
  await call("pdd_open_login", { accountKey });
  const login = (await call("pdd_check_login", { accountKey })).structuredContent;
  assert.equal(
    (await call("pdd_job", { jobId: login.jobId })).structuredContent.state,
    "completed",
  );
  assert.deepEqual((await call("pdd_get_runtime_paths", {})).structuredContent.repairCapabilities, {
    titleLookup: true,
    batchUpload: true,
    rebuildRejected: true,
    editPlans: true,
  });
  await call("pdd_find_problem_dramas", { accountKey });
  await call("pdd_create_repair_task", drama);
  await call("pdd_list_dramas", { accountKey, title: "测试剧" });
  await call("pdd_create_repair_task", { ...drama, positions: [3, 5] });
  await call("pdd_list_repairs", {});
  assert.deepEqual(calls.splice(0), [
    { action: "login", accountKey },
    { action: "check_login", accountKey },
    { action: "paths" },
    { action: "find", accountKey },
    { action: "create", ...drama },
    { action: "list", accountKey, title: "测试剧" },
    { action: "create", ...drama, positions: [3, 5] },
    { action: "history" },
  ]);
  assert.equal(
    (await call("pdd_next_repair", { accountKey, target: { ...drama, positions: [0] } })).isError,
    true,
  );
  const target = { title: "星河入梦" };
  assert.equal(
    (await call("pdd_next_repair", { accountKey, target: { title: " " } })).isError,
    true,
  );
  await call("pdd_next_repair", { accountKey, target });
  assert.deepEqual(calls.splice(0), [{ accountKey, action: "next", target }]);
  const job = (await call("pdd_next_repair", { accountKey })).structuredContent;
  assert.equal((await call("pdd_job", { jobId: job.jobId })).structuredContent.state, "completed");
  assert.deepEqual(calls.splice(0), [{ accountKey, action: "next" }]);
  const upload = { ...input, sha: "c".repeat(64), declaration: 1 };
  assert.equal((await call("pdd_upload_episode", { ...upload, file: "other.mp4" })).isError, true);
  assert.equal(
    (
      await call("pdd_replace_episode", {
        ...input,
        newId: "94",
        version: "1",
        ids: [32, 35],
        agreed: false,
      })
    ).isError,
    true,
  );
  assert.equal(calls.length, 0);
  assert.equal((await call("pdd_handoff_episode", upload)).structuredContent.handedOff, true);
  const { jobId } = (await call("pdd_upload_episode", upload)).structuredContent;
  const status = (await call("pdd_job", { jobId })).structuredContent;
  assert.equal(status.result.stage, "pending_upload");
  assert.deepEqual(calls, Array(2).fill({ ...upload, action: "handoff" }));
});
