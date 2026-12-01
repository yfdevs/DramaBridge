import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** WorkBuddy 5.11.3's shipped WBIPC v1 request pipe. Login stays inside WorkBuddy.
 * The consumer supplies only the discovery path; the gateway belongs to this adapter.
 * This transport only permits model inference, never arbitrary backend requests.
 * WorkBuddy buffers SSE responses (640 KiB limit / 50-second upstream deadline).
 */
export const WORKBUDDY_BASE_URL = "https://www.workbuddy.cn/v2";

export function createWorkbuddyFetch(options: { discoveryPath: string }): typeof globalThis.fetch {
  const base = new URL(WORKBUDDY_BASE_URL);
  const chatPath = `${base.pathname.replace(/\/$/, "")}/chat/completions`;
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== base.origin || url.pathname !== chatPath || url.search || request.method !== "POST") {
      throw new Error("WorkBuddy 通道仅支持已配置的模型对话接口");
    }
    request.signal.throwIfAborted();
    let discovery: { endpoint: string; ticket: string };
    try { discovery = JSON.parse(await readFile(options.discoveryPath, "utf8")); }
    catch { throw new Error("无法连接 WorkBuddy，请先启动并登录 WorkBuddy"); }
    const { endpoint, ticket } = discovery;
    if (typeof endpoint !== "string" || typeof ticket !== "string" || !ticket ||
      (process.platform === "win32" ? !endpoint.startsWith("\\\\.\\pipe\\wbipc-") : !endpoint.startsWith("/"))) {
      throw new Error("WorkBuddy 本地通道配置无效");
    }
    const body = Buffer.from(await request.arrayBuffer());
    if (body.length > 600000) throw new Error("剧本超出 WorkBuddy 通道容量，请分段处理");
    request.signal.throwIfAborted();
    return await new Promise<Response>((resolve, reject) => {
      const socket = createConnection(endpoint);
      const clientNonce = randomBytes(16).toString("base64url");
      let serverNonce = "", buffer = "", done = false, state = "challenge";
      const timer = setTimeout(() => fail(new Error("WorkBuddy 本地通道超时，请缩短剧本后重试")), 55000);
      const cleanup = () => { clearTimeout(timer); request.signal.removeEventListener("abort", onAbort); socket.destroy(); };
      const fail = (error: Error) => { if (!done) { done = true; cleanup(); reject(error); } };
      const onAbort = () => fail(new Error("已取消调用"));
      const send = (frame: unknown) => socket.write(`${JSON.stringify(frame)}\n`);
      const proof = (role: "server" | "client") => {
        const transcript = [role === "server" ? "wbipc-s" : "wbipc-c", "1", endpoint, clientNonce, serverNonce].flatMap(value => {
          const bytes = Buffer.from(value), length = Buffer.alloc(4); length.writeUInt32BE(bytes.length); return [length, bytes];
        });
        return createHmac("sha256", ticket).update(Buffer.concat(transcript)).digest("base64url");
      };
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) { onAbort(); return; }
      socket.once("connect", () => send({ type: "session_hello", protocol_min: 1, protocol_max: 1,
        ticket_id: createHash("sha256").update(ticket).digest("hex").slice(0, 16), client_nonce: clientNonce,
        client: { kind: "app", id: "dramabridge", version: "0.1.0" } }));
      socket.on("error", () => fail(new Error("WorkBuddy 本地通道断开，请确认 WorkBuddy 正在运行且已登录")));
      socket.on("close", () => fail(new Error("WorkBuddy 关闭或登录状态已改变，请重试")));
      socket.on("data", chunk => {
        buffer += chunk.toString("utf8");
        if (Buffer.byteLength(buffer) > 2 * 1024 * 1024) { fail(new Error("WorkBuddy 返回内容过大")); return; }
        let end: number;
        while (!done && (end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          if (!line) continue;
          try {
            const frame = JSON.parse(line);
            if (frame.type === "session_hello_error" || frame.error) throw new Error("WorkBuddy 拒绝请求，请确认已登录并检查当前账号的模型权限");
            if (state === "challenge" && frame.type === "session_challenge") {
              if (frame.protocol !== 1 || typeof frame.server_nonce !== "string" || typeof frame.server_proof !== "string") throw new Error("WorkBuddy 通道协议不兼容");
              serverNonce = frame.server_nonce;
              const expected = Buffer.from(proof("server")), observed = Buffer.from(frame.server_proof);
              if (expected.length !== observed.length || !timingSafeEqual(expected, observed)) throw new Error("WorkBuddy 服务身份验证失败");
              state = "ack"; send({ type: "session_prove", client_proof: proof("client") });
            } else if (state === "ack" && frame.type === "session_hello_ack") {
              if (!Array.isArray(frame.pipes) || !frame.pipes.includes("wb.request")) throw new Error("WorkBuddy 未提供模型请求通道，请先登录");
              state = "pipe"; send({ jsonrpc: "2.0", id: 1, method: "broker/GetPipe", params: { pipe: "wb.request" } });
            } else if (state === "pipe" && frame.id === 1) {
              if (frame.result?.channel !== "c:wb.request" || !frame.result?.methods?.includes("http.fetch")) throw new Error("WorkBuddy 请求通道不兼容");
              state = "response";
              send({ jsonrpc: "2.0", id: 2, method: "c:wb.request/http.fetch", mode: "call", params: {
                method: "POST", path: chatPath, headers: { "content-type": "application/json", accept: "text/event-stream" }, body_b64: body.toString("base64"),
              } });
            } else if (state === "response" && frame.id === 2) {
              const result = frame.result;
              if (!Number.isInteger(result?.status) || result.status < 200 || result.status > 599 || typeof result.body_b64 !== "string") throw new Error("WorkBuddy 返回了无效响应");
              const response = new Response(Buffer.from(result.body_b64, "base64"), { status: result.status, headers: result.headers });
              done = true; cleanup(); resolve(response);
            }
          } catch (error) { fail(error instanceof Error ? error : new Error("WorkBuddy 通道协议错误")); }
        }
      });
    });
  };
}
