import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import type { BrowserContext } from "playwright";

const execute = promisify(execFile);
const states = new WeakMap<BrowserContext, { hidden: boolean; directory: string; pending: Promise<unknown>; request: number }>();

export function profileProcessPattern(directory: string) {
  return `--user-data-dir(?:=|\\s+)"?${resolve(directory).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:"|\\s|$)`;
}

/** Target only native Chrome windows belonging to this exact persistent profile. */
async function nativeVisibility(directory: string, visible: boolean) {
  if (process.platform !== "win32") throw Error("浏览器窗口显示/隐藏目前仅支持 Windows");
  const pattern = profileProcessPattern(directory).replace(/'/g, "''");
  const script = `
$ErrorActionPreference='Stop'
Add-Type @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class DramaBrowserWindows {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public static int[] Apply(int[] ids, bool show) {
    var owners = new HashSet<int>(ids); var windows = new List<IntPtr>();
    EnumWindows((h,l) => {
      uint owner; GetWindowThreadProcessId(h,out owner);
      if (!owners.Contains((int)owner)) return true;
      var name=new StringBuilder(256); GetClassName(h,name,256);
      if (name.ToString() != "Chrome_WidgetWin_1") return true;
      ShowWindowAsync(h,show ? (IsIconic(h) ? 9 : 5) : 0);
      if (show) SetForegroundWindow(h);
      windows.Add(h); return true;
    },IntPtr.Zero);
    int visible=0;
    for (int attempt=0;attempt<10;attempt++) {
      visible=0; foreach(var h in windows) if(IsWindowVisible(h)) visible++;
      if (show ? visible>0 : visible==0) break;
      System.Threading.Thread.Sleep(20);
    }
    return new int[]{windows.Count,visible};
  }
}
'@
$owners=@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '${pattern}' -and $_.CommandLine -notmatch '(?:^|\\s)--type=' } | ForEach-Object { [int]$_.ProcessId })
$result=[DramaBrowserWindows]::Apply([int[]]$owners,${visible ? "$true" : "$false"})
ConvertTo-Json -Compress -InputObject @{windows=$result[0];visibleWindows=$result[1]}
`;
  const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024,
  });
  return JSON.parse(stdout.trim()) as { windows: number; visibleWindows: number };
}

export function registerBrowserVisibility(context: BrowserContext, directory: string, hidden: boolean) {
  states.set(context, { directory, hidden, pending: Promise.resolve(), request: 0 });
}

export function browserIsHidden(context: BrowserContext) {
  return states.get(context)?.hidden ?? false;
}

export async function applyBrowserVisibility(context: BrowserContext) {
  const state = states.get(context);
  if (!state || process.platform !== "win32" || !state.hidden) return;
  const pending = state.pending.catch(() => {}).then(async () => { if (state.hidden) await nativeVisibility(state.directory, false); });
  state.pending = pending;
  await pending;
}

export async function setBrowserVisibility(context: BrowserContext, directory: string, visible: boolean) {
  if (process.platform !== "win32") throw Error("浏览器窗口显示/隐藏目前仅支持 Windows");
  const state = states.get(context) ?? { directory, hidden: false, pending: Promise.resolve(), request: 0 };
  states.set(context, state);
  const previous = state.hidden;
  const request = ++state.request;
  state.hidden = !visible;
  const pending = state.pending.catch(() => {}).then(async () => {
    const result = await nativeVisibility(directory, visible);
    if (!result.windows) throw Error("未找到该账号的可见浏览器实例；真正的无头实例需要停止后重新启动");
    if (visible ? !result.visibleWindows : result.visibleWindows > 0) throw Error("浏览器窗口显隐尚未完成，请稍后重试");
    return { visible, windows: result.windows };
  }).catch(error => { if (state.request === request) state.hidden = previous; throw error; });
  state.pending = pending;
  return pending;
}
