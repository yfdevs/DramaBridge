import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMcpServer, platformTools } from "../src/index.ts";

test("HTTP clients can discover and filter platforms on each interface", async (t) => {
  const platform = { id: "test", label: "Test", running: true };
  const server = await startMcpServer([platformTools(() => [platform])], 0);
  t.after(() => server.close());
  for (const url of server.urls()) {
    const client = new Client({ name: "test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(url)));
      assert.equal((await client.listTools()).tools[0].name, "list_platforms");
      const query = (args) => client.callTool({ name: "list_platforms", arguments: args });
      assert.deepEqual((await query({})).structuredContent.platforms, [platform]);
      assert.deepEqual((await query({ running: false })).structuredContent.platforms, []);
      assert.equal((await query({ running: "true" })).isError, true);
      assert.equal((await query({ typo: true })).isError, true);
      assert.equal((await fetch(url, { headers: { Origin: "https://example.org" } })).status, 403);
      t.diagnostic(new URL(url).hostname === "127.0.0.1" ? "loopback" : "LAN");
    } finally {
      await client.close();
    }
  }
});
