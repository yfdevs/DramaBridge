import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startMcpServer } from "@dramabridge/mcp-server";
import { dailyLogFile } from "@dramabridge/file-utils";
import { createDiagnosticTools } from "../../electron/mcp-diagnostics";

test("MCP diagnostics require consent, redact errors and revalidate cleanup", async t => {
  const dir = await mkdtemp(join(tmpdir(), "drama-diagnostics-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const old = join(dir, "app-2020-01-01.json");
  const entry = {
    version: 1, pid: 1, time: "2020-01-01 12:00:00.000", level: "error", platform: "app",
    scope: "test", message: "failed 13812345678 https://example.com/private",
    details: { error: { message: "timeout token=private", stack: "private" }, account: "private" },
  };
  const line = JSON.stringify(entry);
  await writeFile(old, line);
  await utimes(old, 10, 10);
  await writeFile(dailyLogFile(dir), "bad\n" + JSON.stringify({ ...entry, level: "warn" }));
  await writeFile(join(dir, "config.json"), line);
  let allow = false;
  const moved: string[] = [];
  const server = await startMcpServer([createDiagnosticTools({
    version: "1", sources: [{ id: "app", label: "App", directory: () => dir }],
    async approve(ip) { assert.equal(ip, "127.0.0.1"); return allow; },
    async trash(file) { moved.push(file); },
  })], 0);
  t.after(() => server.close());
  async function call(name = "diagnostic_errors", args = {}) {
    const response = await fetch(server.urls()[0], {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return (await response.json()).result;
  }
  assert.ok((await call()).isError);
  allow = true;
  const response = await call();
  assert.doesNotMatch(JSON.stringify(response), /private|13812345678/);
  assert.equal(response.structuredContent.entries.length, 1);
  assert.match(response.structuredContent.entries[0].reason, /timeout/);
  assert.equal((await call(undefined, { includeWarnings: true, keyword: "FAILED" })).structuredContent.entries.length, 2);
  assert.ok((await call(undefined, { platform: "../" })).isError);
  const cleanup = (confirmPreview?: string) => call("diagnostic_cleanup_logs", { platform: "app", keepDays: 1, confirmPreview });
  const { preview, count } = (await cleanup()).structuredContent;
  assert.equal(count, 1);
  allow = false;
  assert.ok((await cleanup(preview)).isError);
  allow = true;
  await utimes(old, 20, 20);
  assert.ok((await cleanup(preview)).isError);
  assert.deepEqual(moved, []);
  const fresh = (await cleanup()).structuredContent.preview;
  assert.equal((await cleanup(fresh)).structuredContent.moved, 1);
  assert.deepEqual(moved, [old]);
});

import { existsSync } from "node:fs";
import { desktopEntry, isolatedDesktop, type IpcWindow } from "./isolated-desktop";

test("built desktop resolves every registered platform and main and netdisk logs", {
  skip: !existsSync(desktopEntry), timeout: 60000,
}, async t => {
  const { launch } = await isolatedDesktop(t);
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await page.waitForSelector(".app-workspace");
    const { urls } = await page.evaluate(() =>
      (window as unknown as IpcWindow).ipcRenderer.invoke("app:mcp:status"));
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    });
    async function call(name: string) {
      const response = await fetch(urls[0], {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
      });
      const { result } = await response.json();
      assert.ok(result.structuredContent, JSON.stringify(result.content));
      return result.structuredContent;
    }
    const { platforms } = await call("list_platforms");
    const { coverage } = await call("diagnostic_errors");
    assert.deepEqual(coverage.filter((s: { failed: boolean }) => s.failed), []);
    assert.deepEqual(coverage.map((s: { platform: string }) => s.platform),
      ["app", "baidu-netdisk", ...platforms.map((p: { id: string }) => p.id)]);
  } finally {
    await app.close();
  }
});
