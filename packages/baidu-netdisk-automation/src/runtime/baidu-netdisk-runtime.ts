import { readFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { execa } from "execa";
import { prepareBaiduCdpLauncher, prepareMacBaiduNetdiskLaunch } from "./cdp-launcher.js";
import { findBaiduNetdiskExecutable } from "./executable-discovery.js";
export { findBaiduNetdiskExecutable } from "./executable-discovery.js";
import { assertBaiduNativeDownloaderReady, nativeCoreTargets } from "../infrastructure/native-downloader.js";
import { log } from "../infrastructure/logging.js";

import { getJson } from "../infrastructure/utils.js";
import { debugHost } from "../domain/constants.js";
import {
  CdpConnectionError,
  UnsupportedPlatformError,
  cdpConnectionError,
} from "../domain/errors.js";

export {
  configureBaiduNetdiskAutomationLogging,
  flushBaiduNetdiskAutomationLogs,
} from "../infrastructure/logging.js";
export * from "../domain/errors.js";

export const DEFAULT_BAIDU_NETDISK_CDP_PORT = 9337;

const baiduProcessNames = ["BaiduNetdisk", "BaiduNetdiskUnite"];
export const baiduProcessQueryCommand = [
  "$names = @('BaiduNetdisk','BaiduNetdiskUnite');",
  // Querying multiple names directly returns exit code 1 when only one exists.
  "Get-Process | Where-Object { $names -contains $_.ProcessName } |",
  // A terminated process can remain enumerable while another process holds a
  // handle to it. Such an entry must not block the next launch.
  "Where-Object { $_.Refresh(); -not $_.HasExited } | Select-Object -ExpandProperty ProcessName -Unique",
].join(" ");

export type BaiduNetdiskCdpTarget = {
  id: string;
  title: string;
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
};

export type BaiduNetdiskCdpStatus = {
  platform: "baidu-netdisk";
  isWindows: boolean;
  supported: boolean;
  os: NodeJS.Platform;
  port: number;
  appRunning: boolean;
  cdpRunning: boolean;
  probeIssue?: "refused" | "identity" | "targets" | "component";
  probeDetail?: string;
  ready: boolean;
  executablePath?: string;
  targetCount: number;
  checkedAt: string;
  message: string;
};

export type BaiduNetdiskLaunchResult = {
  status: BaiduNetdiskCdpStatus;
  executablePath: string;
  restarted: boolean;
  launchMode?: "direct" | "managed";
};

export type BaiduNetdiskCdpOptions = {
  port?: number;
  executablePath?: string;
  lastDetectedPath?: string;
};

export type StartBaiduNetdiskCdpOptions = BaiduNetdiskCdpOptions & {
  restart?: boolean;
  automatic?: boolean;
  waitMs?: number;
  launcherCacheDir?: string;
  discoverySignal?: AbortSignal;
};

export async function getBaiduNetdiskCdpTargets(port = DEFAULT_BAIDU_NETDISK_CDP_PORT) {
  return getJson<BaiduNetdiskCdpTarget[]>(`http://${debugHost}:${port}/json/list`);
}

function readVersion(port: number) {
  return getJson<{ "User-Agent"?: string }>(`http://${debugHost}:${port}/json/version`);
}

function hasBaiduTarget(targets: BaiduNetdiskCdpTarget[]) {
  return targets.some(({ url }) => /BaiduNetdisk|core\.asar|pan\.baidu\.com/.test(url));
}

export async function isBaiduNetdiskCdpPort(port = DEFAULT_BAIDU_NETDISK_CDP_PORT) {
  try {
    return /baidunetdisk/i.test((await readVersion(port))["User-Agent"] ?? "")
      || hasBaiduTarget(await getBaiduNetdiskCdpTargets(port));
  } catch {
    return false;
  }
}

function refused(error: unknown) {
  return error instanceof Error && (error.cause as NodeJS.ErrnoException | undefined)?.code === "ECONNREFUSED";
}

async function execText(file: string, args: string[]) {
  const { stdout } = await execa(file, args, {
    timeout: 15_000,
    windowsHide: true,
  });
  return stdout;
}

export function parseMacBaiduProcesses(output: string) {
  return output.split(/\r?\n/).flatMap(line => {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match) return [];
    const original = /^(.+\.app\/Contents\/MacOS\/BaiduNetdisk)(?=\s+(?:--|-psn_)|$)/.exec(match[2]!);
    const managed = /^(.+\/Electron\.app\/Contents\/MacOS\/Electron)\s/.exec(match[2]!);
    if (!original && !(managed && /(?:^|\s)--dramabridge-baidu-netdisk(?:\s|$)/.test(match[2]!) && !/(?:^|\s)--type=/.test(match[2]!))) return [];
    return [{ pid: Number(match[1]), executable: (original ?? managed)![1]! }];
  });
}

async function getMacBaiduProcesses() {
  return parseMacBaiduProcesses(await execText("/bin/ps", ["-axo", "pid=,command="]));
}

export async function stopMacBaiduNetdiskProcesses(dependencies = {
  list: getMacBaiduProcesses,
  terminate: (pid: number) => { process.kill(pid, "SIGTERM"); },
  wait: () => new Promise<void>(resolve => setTimeout(resolve, 200)),
}, timeoutMs = 10_000) {
  let lastError: unknown;
  for (const item of await dependencies.list()) {
    try { dependencies.terminate(item.pid); }
    catch (error) { lastError = error; }
  }
  const started = Date.now();
  let remaining = await dependencies.list();
  while (remaining.length && Date.now() - started < timeoutMs) {
    await dependencies.wait();
    remaining = await dependencies.list();
  }
  if (remaining.length) throw Object.assign(new Error("百度网盘未能退出，请先在 Mac 上退出百度网盘后再重启连接"), { cause: lastError });
}

async function getRunningBaiduProcesses() {
  if (process.platform === "darwin") return (await getMacBaiduProcesses()).map(item => String(item.pid));
  if (process.platform !== "win32") return [];

  const output = await execText("powershell.exe", ["-NoProfile", "-Command", baiduProcessQueryCommand]);

  return output
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

const windowsProcessDependencies = {
  getRunningProcesses: getRunningBaiduProcesses,
  killProcess: (name: string) => execText("taskkill.exe", ["/IM", `${name}.exe`, "/T", "/F"]),
};

export async function stopBaiduNetdiskProcesses(dependencies?: typeof windowsProcessDependencies, timing = {
  timeoutMs: 10_000,
  wait: () => new Promise<void>(resolve => setTimeout(resolve, 300)),
  now: () => Date.now(),
}) {
  if (!dependencies && process.platform === "darwin") return stopMacBaiduNetdiskProcesses();
  dependencies ??= windowsProcessDependencies;
  let lastKillError: unknown;
  const startedAt = timing.now();
  let remaining: string[];
  do {
    for (const name of baiduProcessNames) {
      // Killing the parent tree can also remove the engine process. Never reuse
      // the process snapshot from before the previous taskkill call.
      const runningProcesses = await dependencies.getRunningProcesses();
      if (!runningProcesses.some((runningName) => runningName.toLowerCase() === name.toLowerCase())) continue;
      try {
        await dependencies.killProcess(name);
      } catch (error) {
        // A process can exit between discovery and taskkill, or while taskkill
        // walks its children. The final process query determines success.
        lastKillError = error;
      }
    }
    remaining = await dependencies.getRunningProcesses();
    if (!remaining.length) return;
    if (timing.now() - startedAt >= timing.timeoutMs) break;
    await timing.wait();
  } while (timing.now() - startedAt < timing.timeoutMs);
  // Recheck after the final wait: exit may have completed at the deadline.
  remaining = await dependencies.getRunningProcesses();
  if (remaining.length > 0) {
    const reason = lastKillError instanceof Error ? `；结束进程失败：${lastKillError.message}` : "";
    throw Object.assign(new Error(`百度网盘旧进程未能退出，重启失败（残留进程：${remaining.join("、")}）${reason}。请检查客户端是否以管理员身份运行或被其他程序重新拉起`), { cause: lastKillError });
  }
}

async function waitForCdpStatus(
  options: Required<Pick<BaiduNetdiskCdpOptions, "port">> & Pick<BaiduNetdiskCdpOptions, "executablePath">,
  timeoutMs: number,
) {
  const startedAt = Date.now();
  let lastStatus = await checkBaiduNetdiskCdpStatus(options);

  while (!lastStatus.ready && Date.now() - startedAt < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    lastStatus = await checkBaiduNetdiskCdpStatus(options);
  }

  return lastStatus;
}

async function checkBaiduNetdiskCdpStatusPromise(
  options: BaiduNetdiskCdpOptions = {},
): Promise<BaiduNetdiskCdpStatus> {
  const port = options.port ?? DEFAULT_BAIDU_NETDISK_CDP_PORT;
  const isWindows = process.platform === "win32";
  const supported = isWindows || process.platform === "darwin";
  const os = process.platform;
  const checkedAt = new Date().toISOString();

  if (!supported) {
    return {
      platform: "baidu-netdisk",
      isWindows,
      supported,
      os,
      port,
      appRunning: false,
      cdpRunning: false,
      ready: false,
      targetCount: 0,
      checkedAt,
      message: "百度网盘 CDP 自动化当前支持 Windows 和 macOS",
    };
  }

  // A stalled page list does not mean the client's debugging port is closed.
  const [[version, list], executablePath] = await Promise.all([
    Promise.allSettled([readVersion(port), getBaiduNetdiskCdpTargets(port)]),
    findBaiduNetdiskExecutable(options.executablePath, {
      quickOnly: true, lastDetectedPath: options.lastDetectedPath,
    }).catch(() => undefined),
  ]);
  const targets = list.status === "fulfilled" && Array.isArray(list.value)
    ? list.value.filter(target => typeof target?.url === "string") : [];
  const cdpRunning = version.status === "fulfilled" &&
    (/baidunetdisk/i.test(version.value?.["User-Agent"] ?? "") || hasBaiduTarget(targets));
  const appRunning = cdpRunning || (await getRunningBaiduProcesses()).length > 0;
  let probeIssue: BaiduNetdiskCdpStatus["probeIssue"];
  let probeDetail: string | undefined;
  let componentError = "";
  if (!cdpRunning) {
    probeIssue = version.status === "rejected" && list.status === "rejected"
      && refused(version.reason) && refused(list.reason) ? "refused" : "identity";
    probeDetail = version.status === "rejected" ? String(version.reason) : "客户端标识不匹配";
  } else if (!nativeCoreTargets(port, targets).length) {
    probeIssue = "targets";
    probeDetail = list.status === "rejected" ? String(list.reason) : "主窗口尚未就绪";
  } else {
    try { await assertBaiduNativeDownloaderReady(port, targets); }
    catch (error) {
      probeIssue = "component";
      componentError = error instanceof Error ? error.message : String(error);
      probeDetail = componentError;
    }
  }
  const ready = !probeIssue;

  return {
    platform: "baidu-netdisk",
    isWindows,
    supported,
    os,
    port,
    appRunning,
    cdpRunning,
    probeIssue,
    probeDetail,
    ready,
    executablePath,
    targetCount: targets.length,
    checkedAt,
    message: ready
      ? "百度网盘已连接，可以自动下载素材"
      : probeIssue === "identity" ? "暂时无法确认百度网盘连接，请检查客户端是否响应"
      : componentError || (cdpRunning ? "正在连接百度网盘，请等待客户端主窗口和下载功能就绪" : (appRunning
        ? '百度网盘已打开，但软件尚未连接。请点击“重启连接”，完成登录后再重试任务'
        : '百度网盘未启动。请点击“启动并连接”，完成登录后再重试任务')),
  };
}

export function checkBaiduNetdiskCdpStatusEffect(
  options: BaiduNetdiskCdpOptions = {},
): Effect.Effect<BaiduNetdiskCdpStatus> {
  return Effect.promise(() => checkBaiduNetdiskCdpStatusPromise(options));
}

export function checkBaiduNetdiskCdpStatus(options: BaiduNetdiskCdpOptions = {}) {
  return Effect.runPromise(checkBaiduNetdiskCdpStatusEffect(options));
}

async function startBaiduNetdiskCdpPromise(
  options: StartBaiduNetdiskCdpOptions = {},
): Promise<BaiduNetdiskLaunchResult> {
  const port = options.port ?? DEFAULT_BAIDU_NETDISK_CDP_PORT;
  const waitMs = options.waitMs ?? (process.platform === "darwin" ? 20_000 : 12_000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("百度网盘 CDP 端口必须为 1 到 65535 的整数");

  if (process.platform !== "win32" && process.platform !== "darwin") {
    throw new Error("百度网盘 CDP 启动当前支持 Windows 和 macOS");
  }

  const currentStatus = await checkBaiduNetdiskCdpStatus({ ...options, port });
  // Recheck immediately before an automatic restart. A timeout is inconclusive.
  if (options.automatic && currentStatus.probeIssue !== "refused" ||
      currentStatus.ready && !options.restart) {
    return {
      status: currentStatus,
      executablePath: currentStatus.executablePath ?? "",
      restarted: false,
    };
  }

  if (currentStatus.appRunning && !currentStatus.ready && !options.restart) {
    if (currentStatus.cdpRunning) throw new Error(currentStatus.message);
    throw new Error(
      "百度网盘已启动，但不是 CDP 模式。请显式点击“重启为 CDP 模式”，该操作会先关闭当前百度网盘客户端再重新打开",
    );
  }

  const executablePath = currentStatus.executablePath ?? await findBaiduNetdiskExecutable(options.executablePath, {
    lastDetectedPath: options.lastDetectedPath, signal: options.discoverySignal,
  });
  options.discoverySignal?.throwIfAborted();
  const shouldRestart = Boolean(options.restart);
  const macLauncher = process.platform === "darwin"
    ? await prepareMacBaiduNetdiskLaunch(executablePath, options.launcherCacheDir ?? path.join(os.homedir(), "Library", "Application Support", "DramaBridge", "baidu-netdisk-cdp"), port)
    : undefined;

  if (shouldRestart) {
    await stopBaiduNetdiskProcesses();
    await new Promise((resolve) => setTimeout(resolve, 800));
  }

  const launch = async (executable: string, args: string[] = []) => {
    const child = spawn(executable, [...args, `--remote-debugging-port=${port}`, `--remote-debugging-address=${debugHost}`], {
      cwd: path.dirname(executablePath), detached: true, stdio: "ignore", windowsHide: true,
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
  };
  if (macLauncher) await rm(macLauncher.startupErrorPath, { force: true });
  await launch(macLauncher?.executable ?? executablePath, macLauncher?.args);
  let status = await waitForCdpStatus({ port, executablePath }, waitMs);
  let launchMode: "direct" | "managed" = macLauncher ? "managed" : "direct";
  if (!macLauncher && !status.ready && !status.cdpRunning) {
    // Older clients accept the switch directly. Newer clients may remove it
    // during bootstrap; adapt in our own cache without changing their files.
    log("百度网盘未保留调试端口，准备独立启动适配", { executablePath });
    const launcher = await prepareBaiduCdpLauncher(executablePath,
      options.launcherCacheDir ?? path.join(os.tmpdir(), "dramabridge-baidu-cdp-launchers"), port);
    await stopBaiduNetdiskProcesses();
    await launch(launcher);
    status = await waitForCdpStatus({ port, executablePath }, waitMs);
    launchMode = "managed";
  }

  if (!status.ready) {
    const startupError = macLauncher ? await readFile(macLauncher.startupErrorPath, "utf8").catch(() => "") : "";
    throw new Error(startupError ? `百度网盘 Mac 启动失败：${startupError}` : status.message);
  }

  return {
    status,
    executablePath,
    restarted: shouldRestart,
    launchMode,
  };
}

export function startBaiduNetdiskCdpEffect(
  options: StartBaiduNetdiskCdpOptions = {},
): Effect.Effect<BaiduNetdiskLaunchResult, CdpConnectionError | UnsupportedPlatformError> {
  if (process.platform !== "win32" && process.platform !== "darwin") {
    return Effect.fail(new UnsupportedPlatformError({
      message: "百度网盘 CDP 启动当前支持 Windows 和 macOS",
      platform: process.platform,
    }));
  }

  return Effect.tryPromise({
    try: () => startBaiduNetdiskCdpPromise(options),
    catch: (error) => cdpConnectionError(error, options.port ?? DEFAULT_BAIDU_NETDISK_CDP_PORT),
  });
}

export function startBaiduNetdiskCdp(options: StartBaiduNetdiskCdpOptions = {}) {
  return Effect.runPromise(startBaiduNetdiskCdpEffect(options));
}
