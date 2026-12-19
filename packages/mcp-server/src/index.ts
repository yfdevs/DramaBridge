import { createServer, type ServerResponse, type IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";
import { once } from "node:events";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export type RegisterTools = (server: McpServer, context: { local: boolean }) => void;

type PlatformState = { id: string; label: string; running: boolean | null };

export function platformTools(list: () => PlatformState[]): RegisterTools {
  return (server) => {
    server.registerTool(
      "list_platforms",
      {
        description: "列出各平台和运行状态。running 为 null 表示状态未知。",
        annotations: { readOnlyHint: true },
        inputSchema: z.strictObject({
          running: z.boolean().optional().describe("仅查询运行中或已停止的平台"),
        }),
      },
      ({ running }) => {
        const platforms = list().filter(
          (item) => running === undefined || item.running === running,
        );
        return {
          structuredContent: { platforms },
          content: [{ type: "text", text: JSON.stringify(platforms) }],
        };
      },
    );
  };
}

function localNetwork(ip = "") {
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip);
}

export function mcpUrls(port: number) {
  const addresses = new Set(["127.0.0.1"]);
  for (const entry of Object.values(networkInterfaces()).flat()) {
    if (entry?.family === "IPv4" && !entry.internal && localNetwork(entry.address)) {
      addresses.add(entry.address);
    }
  }
  return Array.from(addresses, (ip) => `http://${ip}:${port}/mcp`);
}

export async function startMcpServer(modules: RegisterTools[], port = 18440) {
  z.number().int().min(0).max(65535).parse(port);
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { localAddress, localPort, remoteAddress } = req.socket;
    const hosts = [localAddress, ...(localAddress === "127.0.0.1" ? ["localhost"] : [])];
    if (
      !localNetwork(remoteAddress) ||
      !localNetwork(localAddress) ||
      !hosts.some((host) => req.headers.host === `${host}:${localPort}`) ||
      (req.headers.origin !== undefined && req.headers.origin !== `http://${req.headers.host}`)
    ) {
      return res.writeHead(403).end();
    }
    if (req.url !== "/mcp") return res.writeHead(404).end();
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();

    // Stateless transports are single-use. Never share a protocol session between clients.
    const server = new McpServer({ name: "dramabridge", version: "0.1.0" });
    res.once("close", () => void server.close().catch(() => undefined));
    const local = remoteAddress === localAddress || remoteAddress?.startsWith("127.") === true;
    for (const register of modules) register(server, { local });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: 65536,
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }

  const http = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  http.listen(port, "0.0.0.0");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("MCP 监听地址无效");
  return {
    urls: () => mcpUrls(address.port),
    close() {
      const closed = once(http, "close");
      http.close();
      http.closeAllConnections();
      return closed;
    },
  };
}
