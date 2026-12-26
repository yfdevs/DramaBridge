import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// STARTUPINFO.lpDesktop places the very first window, including any startup dialogs,
// on a private desktop. We never switch the user's input desktop.
const launchScript = String.raw`
$ErrorActionPreference = "Stop"
$exe = [IO.Path]::Combine([Environment]::CurrentDirectory, "electron.exe")
if (Get-Process -Name electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }) {
  [Console]::WriteLine("BUSY")
  exit 2
}
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;

public static class StudioDesktop {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Startup {
    public int size;
    public string reserved, desktop, title;
    public int x, y, width, height, columns, lines, attributes, flags;
    public short show, reservedSize;
    public IntPtr reservedData, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo {
    public IntPtr process, thread;
    public int pid, tid;
  }
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr security);
  [DllImport("user32.dll")]
  static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcess(string path, StringBuilder args, IntPtr processSecurity, IntPtr threadSecurity,
    bool inherit, int flags, IntPtr environment, string cwd, ref Startup startup, out ProcessInfo info);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, int timeout);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr handle, int exitCode);

  public static void Run(string exe) {
    var name = "DramaBridge-" + Guid.NewGuid().ToString("N");
    var desktop = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    if (desktop == IntPtr.Zero) throw new Win32Exception();
    var info = new ProcessInfo();
    try {
      using (var pipe = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable)) {
        var startup = new Startup();
        startup.size = Marshal.SizeOf(startup);
        startup.desktop = name;
        startup.flags = 0x100; // STARTF_USESTDHANDLES
        startup.error = pipe.ClientSafePipeHandle.DangerousGetHandle();
        var args = new StringBuilder("\"" + exe + "\" --remote-debugging-address=127.0.0.1 --remote-debugging-port=0" +
          " --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows" +
          " --disable-features=CalculateNativeWinOcclusion --mute-audio");
        if (!CreateProcess(exe, args, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero,
            Path.GetDirectoryName(exe), ref startup, out info)) throw new Win32Exception();
        pipe.DisposeLocalCopyOfClientHandle();
        CloseHandle(info.thread);
        Task.Run(() => {
          using (var reader = new StreamReader(pipe)) {
            string line;
            while ((line = reader.ReadLine()) != null)
              if (line.StartsWith("DevTools listening on ws://127.0.0.1:")) Console.WriteLine(line);
          }
        });
        // EOF also occurs if DramaBridge exits unexpectedly.
        var disconnected = Task.Run(() => Console.ReadLine());
        while (WaitForSingleObject(info.process, 200) == 258 && !disconnected.IsCompleted) {}
      }
    } finally {
      if (info.process != IntPtr.Zero) {
        if (WaitForSingleObject(info.process, 5000) == 258) TerminateProcess(info.process, 1);
        CloseHandle(info.process);
      }
      CloseDesktop(desktop);
    }
  }
}
'@
[StudioDesktop]::Run($exe)
`;

export function launchBackgroundStudio(cwd: string) {
  const helper = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", launchScript],
    {
      cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let error = "";
  helper.stderr.on("data", (data) => {
    error = (error + data).slice(-500);
  });
  helper.stdin.on("error", () => {}); // The helper may already have exited.
  const closed = new Promise<void>((resolve) => helper.once("close", () => resolve()));
  const lines = createInterface({ input: helper.stdout });
  const endpoint = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("连接后台工作台超时")), 30000);
    helper.once("error", reject);
    helper.once("close", () => reject(new Error("后台工作台已退出 " + error)));
    lines.once("line", (line) => {
      clearTimeout(timer);
      if (line === "BUSY") return reject(new Error("请先退出已打开的大狗熊，再点击测试"));
      const match = line.match(
        /^DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)$/,
      );
      if (match) resolve(match[1]);
      else reject(new Error("无法识别后台工作台的调试地址"));
    });
    void closed.then(() => clearTimeout(timer));
  });
  return {
    endpoint,
    async close() {
      helper.stdin.end();
      await closed;
    },
  };
}
