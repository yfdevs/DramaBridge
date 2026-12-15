import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { log, warn } from "../shared/logger.js";
import type { BaiduDramaRuntimeOptions } from "../shared/types.js";

const host = "pic.rmb.bdstatic.com";
// Both scripts are loaded synchronously by the public playlet login page.
const scripts = [
  "/activity/2024-12/1734526599744/b963f09a6c95.js",
  "/activity/2024-12/1734601580480/acb0c2ccb572.js",
];
const candidates = ["27.159.75.161", "61.147.237.35"];
const headers = { Range: "bytes=0-127" };
type FetchScript = NonNullable<BaiduDramaRuntimeOptions["fetchCdnScript"]>;

function checkResponse(status: number | undefined, type?: string | null) {
  if ((status !== 200 && status !== 206) || !/^(?:application|text)\/(?:x-)?javascript\b/i.test(type ?? "")) {
    throw new Error("百度静态资源响应异常");
  }
}

async function probeDefault(path: string, signal: AbortSignal, fetchScript: FetchScript) {
  // Electron's network stack follows the system proxy, like the desktop browser.
  const response = await fetchScript(`https://${host}${path}`, {
    headers, signal, credentials: "omit", redirect: "error", cache: "no-store",
  });
  const reader = response.body?.getReader();
  try {
    checkResponse(response.status, response.headers.get("content-type"));
    const first = await reader?.read();
    if (!first?.value?.byteLength) throw new Error("百度静态资源为空");
  } finally {
    await reader?.cancel().catch(() => undefined);
  }
}

async function probeCandidate(path: string, ip: string, signal: AbortSignal) {
  // Connect to the candidate directly, keeping Host, SNI and certificate checks
  // for the original domain. Never send account data to a probe.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get({
      hostname: ip, path, servername: host, headers: { ...headers, Host: host },
      signal, agent: false,
    }, resolve).once("error", reject);
  });
  try {
    checkResponse(response.statusCode, response.headers["content-type"]);
    for await (const chunk of response) if (chunk.length) return;
    throw new Error("百度静态资源为空");
  } finally {
    response.destroy();
  }
}

async function tryWithin<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  try {
    return await Promise.race([
      run(controller.signal),
      delay(timeoutMs, undefined, { signal: controller.signal }),
    ]);
  } catch {
    return undefined;
  } finally {
    controller.abort();
  }
}

export function createBaiduCdnResolver(probe = probeCandidate, timeoutMs = 2_000) {
  async function select(fetchScript: FetchScript) {
    const normal = await tryWithin(timeoutMs, signal =>
      Promise.all(scripts.map(path => probeDefault(path, signal, fetchScript))),
    );
    if (normal) return "default";
    // The first node to serve BOTH scripts wins. Abort the rest immediately.
    return tryWithin(timeoutMs, signal => Promise.any(candidates.map(async ip => {
      await Promise.all(scripts.map(path => probe(path, ip, signal)));
      return ip;
    })));
  }

  // A group of accounts starts in parallel. Share only the pending probes so
  // stopping and restarting the service always tests the current network.
  let pending: ReturnType<typeof select> | undefined;
  return async (options: BaiduDramaRuntimeOptions): Promise<string[]> => {
    pending ??= select(options.fetchCdnScript ?? fetch).finally(() => { pending = undefined; });
    const result = await pending;
    if (result === "default") {
      log(options, "百度静态资源访问正常，使用默认解析", { host }, "browser");
      return [];
    }
    if (!result) {
      warn(options, "百度静态资源默认和备用节点均未通过检测，保留默认解析继续启动", { host }, "browser");
      return [];
    }
    log(options, "百度静态资源默认访问异常，本次浏览器改用备用节点", { host, ip: result }, "browser");
    return [`--host-resolver-rules=MAP ${host} ${result}`];
  };
}

export const baiduCdnBrowserArgs = createBaiduCdnResolver();
