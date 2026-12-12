import { execa } from "execa";
import path from "node:path";

export type InstallLocations = { hints: string[]; roots: string[] };

// Emit drives first so a slow shortcut or registry provider cannot hide them.
const windowsQuery = String.raw`
$env:PSModulePath = "$PSHOME\Modules"
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
[IO.DriveInfo]::GetDrives() | Where-Object {
  $_.DriveType -in 'Fixed','Removable','Ram' -and $_.IsReady
} | ForEach-Object { $_.Name }
Get-Process -Name BaiduNetdisk,BaiduNetdiskUnite | ForEach-Object { $_.Path }
foreach ($base in 'HKCU:\Software','HKLM:\Software','HKLM:\Software\WOW6432Node') {
  foreach ($product in 'BaiduNetdisk','BaiduYunGuanjia') {
    $item = Get-ItemProperty -LiteralPath "$base\Baidu\$product"
    $item.InstallDir
    $item.InstallPath
  }
  $version = "$base\Microsoft\Windows\CurrentVersion"
  $item = Get-ItemProperty -LiteralPath "$version\App Paths\BaiduNetdisk.exe"
  $item.'(default)'
  $item.Path
  Get-ItemProperty -Path "$version\Uninstall\*" |
    Where-Object { $_.DisplayName -match '百度网盘|百度云管家|BaiduNetdisk|BaiduYunGuanjia' } |
    ForEach-Object { $_.InstallLocation; $_.DisplayIcon; $_.UninstallString }
}
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in 'DesktopDirectory','CommonDesktopDirectory','Programs','CommonPrograms') {
  $dir = [Environment]::GetFolderPath($folder)
  if (!$dir -or !$shell) { continue }
  Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -File -Recurse:($folder -like '*Programs') |
    Where-Object { $_.BaseName -match '百度网盘|百度云管家|BaiduNetdisk|BaiduYunGuanjia' } |
    ForEach-Object { $shell.CreateShortcut($_.FullName).TargetPath }
}
`;

export function parseWindowsLocations(output: string): InstallLocations {
  const roots = new Set<string>();
  const hints = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    // An uninstall command or icon is only a directory hint. Never execute it.
    const value = line.trim().replace(/,\s*-?\d+$/, "");
    const location = /^"([^"]+)"/.exec(value)?.[1] ?? value.replace(/(\.exe)\s+.*$/i, "$1");
    if (!/^[a-z]:[\\/]/i.test(location)) continue;
    if (location.length === 3) roots.add(location);
    else hints.add(/\.(exe|ico|dll)$/i.test(location) ? path.win32.dirname(location) : location);
  }
  return { roots: [...roots], hints: [...hints] };
}

const queryOptions = { windowsHide: true, timeout: 5000, reject: false } as const;

export async function systemInstallLocations(platform: NodeJS.Platform, homeDir: string): Promise<InstallLocations> {
  if (platform === "win32") {
    // A missing registry branch can set a failure exit code even after useful output.
    const result = await execa("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsQuery], queryOptions);
    return parseWindowsLocations(result.stdout);
  }
  if (platform === "darwin") {
    const result = await execa("/usr/bin/mdfind", [
      "kMDItemFSName == 'BaiduNetdisk.app'cd || kMDItemFSName == '百度网盘.app'cd || kMDItemFSName == 'BaiduNetdisk'cd",
    ], queryOptions);
    const hints = result.stdout.split("\n").map(file => file.replace(/\/Contents\/MacOS\/BaiduNetdisk$/, ""))
      .filter(file => file.startsWith("/") && file.endsWith(".app"));
    return { hints, roots: [homeDir, "/Applications", "/Users/Shared"] };
  }
  return { hints: [], roots: [] };
}

// A filename alone is insufficient when an automatic launch can originate in
// any writable folder. Pass the path as data, never as a shell expression.
const verifyWindowsClient = String.raw`
$env:PSModulePath = "$PSHOME\Modules"
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new()
$file = [Console]::ReadLine()
$signature = Get-AuthenticodeSignature -LiteralPath $file
if ($signature.Status -ne 'Valid') { exit 1 }
$publisher = $signature.SignerCertificate.GetNameInfo('SimpleName', $false)
$info = (Get-Item -LiteralPath $file).VersionInfo
if ($publisher -notmatch '^(Baidu\b|Beijing (Baidu|Duyou)\b|百度|北京(百度|度友))' -or
    $info.ProductName -notmatch 'BaiduNetdisk|BaiduYunGuanjia|百度网盘|百度云管家') { exit 1 }
exit 0
`;

export async function verifyInstalledClient(executable: string) {
  if (process.platform === "win32") {
    const result = await execa("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", verifyWindowsClient],
      { ...queryOptions, input: executable + "\n", timeout: 10_000 });
    return result.exitCode === 0;
  }
  if (process.platform === "darwin") {
    const bundle = path.dirname(path.dirname(path.dirname(executable)));
    const result = await execa("/usr/bin/codesign", ["--verify", "-R=anchor apple generic", bundle],
      { ...queryOptions, timeout: 15_000 });
    return result.exitCode === 0;
  }
  return false;
}
