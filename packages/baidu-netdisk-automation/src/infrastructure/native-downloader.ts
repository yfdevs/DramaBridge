import { withPage, type CdpPage } from "./cdp.js";
import type { CdpTarget } from "../domain/types.js";

const responsiveTargets = new Map<number, string>();

export function nativeCoreTargets(port: number, targets: CdpTarget[]) {
  const preferred = responsiveTargets.get(port);
  const candidates = targets.filter(target => target.webSocketDebuggerUrl && target.url.includes("core.asar")
    && !/#\/(bubble_menu|sestonMenu|workspace)/.test(target.url));
  return candidates.sort((a, b) => Number(b.webSocketDebuggerUrl === preferred) - Number(a.webSocketDebuggerUrl === preferred));
}

/** Only idempotent native reads may try a second core window. Never replay a command. */
export async function readNativePage<T>(
  port: number,
  targets: CdpTarget[],
  read: (page: CdpPage) => Promise<T>,
): Promise<T> {
  const candidates = nativeCoreTargets(port, targets);
  if (!candidates.length) throw new Error("百度网盘 CDP 核心页面暂不可用");
  let lastError: unknown;
  for (const target of candidates.slice(0, 2)) {
    try {
      const value = await withPage(target, read, 8_000);
      responsiveTargets.set(port, target.webSocketDebuggerUrl!);
      return value;
    } catch (error) {
      lastError = error;
      if (responsiveTargets.get(port) === target.webSocketDebuggerUrl) responsiveTargets.delete(port);
    }
  }
  throw lastError;
}

export const baiduNativeDownloaderProbeExpression = `(() => {
  try {
    const downloader = require("@electron/remote").app.$downloader;
    return {
      ready: typeof downloader?.addDownloadTask === "function"
        && typeof downloader?.getDownloadTasks === "function",
    };
  } catch (error) {
    return { ready: false, error: String(error?.message || error) };
  }
})()`;

export async function assertBaiduNativeDownloaderReady(port: number, targets: CdpTarget[]) {
  await readNativePage(port, targets, async page => {
    const state = await page.evaluate<{ready: boolean; error?: string}>(
      baiduNativeDownloaderProbeExpression, 10_000, "检查网盘下载组件",
    );
    if (!state.ready) {
      throw new Error(
        "[BAIDU_NETDISK_CLIENT_RESTART_REQUIRED] 百度网盘客户端下载组件不可用，" +
        "可能在更新后仍使用旧进程。请在百度网盘服务页重启为 CDP 模式，再重启对应平台服务。" +
        (state.error ? ` 原因：${state.error}` : ""),
      );
    }
  });
}
