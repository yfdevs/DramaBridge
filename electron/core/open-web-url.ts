import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

type Browser = { executable: string; args?: string[] };

export function windowsWebBrowsers(env: NodeJS.ProcessEnv): Browser[] {
  const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter((root): root is string => Boolean(root));
  return roots.flatMap(root => [
    { executable: join(root, "Microsoft", "Edge", "Application", "msedge.exe") },
    { executable: join(root, "Google", "Chrome", "Application", "chrome.exe") },
    { executable: join(root, "Mozilla Firefox", "firefox.exe") },
  ]);
}

function launchBrowser(browser: Browser, url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(browser.executable, [...browser.args ?? [], url], { detached: true, stdio: "ignore", windowsHide: true, shell: false });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

/** A broken Windows HTTP association must not prevent opening a working local service. */
export async function openWebUrl(url: string, options: {
  openExternal: (url: string) => Promise<void>;
  platform: string;
  browsers: () => Promise<Browser[]>;
  exists?: (path: string) => boolean;
  launch?: (browser: Browser, url: string) => Promise<void>;
}) {
  if (!["http:", "https:"].includes(new URL(url).protocol)) throw new Error("仅支持网页地址");
  try { await options.openExternal(url); return; }
  catch (error) { if (options.platform !== "win32") throw error; }
  const exists = options.exists ?? existsSync;
  for (const browser of await options.browsers()) {
    if (!exists(browser.executable)) continue;
    try { await (options.launch ?? launchBrowser)(browser, url); return; }
    catch { /* A missing or damaged browser must not prevent trying the next one. */ }
  }
  throw new Error(`无法启动浏览器。请安装或修复 Edge / Chrome，或将此地址粘贴到浏览器：${url}`);
}
