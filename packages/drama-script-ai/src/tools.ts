import { spawn, execFile } from "node:child_process";
import { access, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { ScriptAiTool } from "./index.js";

export type ScriptAiShellOptions = { cwd: string; executable?: string; timeoutMs?: number };
export type ScriptAiImage = { data: string; mimeType: string };

export async function runToolProcess(executable: string, args: string[], options: { cwd: string; signal?: AbortSignal; timeoutMs?: number; maxOutputBytes?: number }) {
  options.signal?.throwIfAborted();
  return new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve, reject) => {
    const child = spawn(executable, args, { cwd: options.cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let bytes = 0, failure: Error | undefined;
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      if (process.platform === "win32" && child.pid) {
        execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => { if (child.exitCode === null) child.kill(); });
      } else if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    };
    const abort = () => stop(new DOMException("已取消执行", "AbortError"));
    const timer = setTimeout(() => stop(new Error("工具执行超时")), options.timeoutMs ?? 60000);
    const cleanup = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const collect = (target: Buffer[], chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > (options.maxOutputBytes ?? 1024 * 1024)) stop(new Error("工具输出超过限制，请缩小查询范围"));
      else target.push(chunk);
    };
    child.stdout.on("data", chunk => collect(stdout, chunk));
    child.stderr.on("data", chunk => collect(stderr, chunk));
    child.once("error", error => { cleanup(); reject(new Error(`无法启动工具：${error.message}`)); });
    child.once("close", exitCode => { cleanup(); if (failure) reject(failure); else resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), exitCode }); });
  });
}

export async function createBashTool(options: ScriptAiShellOptions): Promise<ScriptAiTool> {
  if (!path.isAbsolute(options.cwd)) throw new Error("Bash 工作目录必须是绝对路径");
  const cwd = await realpath(options.cwd);
  let executable = options.executable;
  if (!executable && process.platform === "win32") {
    for (const candidate of ["C:/Program Files/Git/bin/bash.exe", "C:/Program Files/Git/usr/bin/bash.exe"]) {
      if (await access(candidate).then(() => true, () => false)) { executable = candidate; break; }
    }
    if (!executable) throw new Error("未找到 Git Bash，请安装 Git for Windows 或由调用方指定 Bash 路径");
  }
  executable ??= "/bin/bash";
  return {
    name: "Bash", description: "Execute a Bash command in the task working directory. Use only for the requested task. The working directory is not a filesystem sandbox; do not modify source materials or read account credentials.",
    parameters: { type: "object", properties: { command: { type: "string", maxLength: 12000 } }, required: ["command"], additionalProperties: false },
    execute: async (args, signal) => {
      if (typeof args.command !== "string" || !args.command.trim() || args.command.length > 12000) throw new Error("Bash 命令无效");
      const result = await runToolProcess(executable, ["--noprofile", "--norc", "-c", args.command], { cwd, signal, timeoutMs: Math.min(options.timeoutMs ?? 60000, 300000) });
      return { text: `Exit code: ${result.exitCode}\n${result.stdout}\n${result.stderr}`, isError: result.exitCode !== 0 };
    },
  };
}

export async function readToolImage(file: string, directories: string[], maxBytes = 350000): Promise<ScriptAiImage> {
  if (!path.isAbsolute(file)) throw new Error("图片路径必须是绝对路径");
  const resolved = await realpath(file);
  const roots = await Promise.all(directories.map(directory => realpath(directory)));
  if (!roots.some(root => { const relative = path.relative(root, resolved); return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); })) throw new Error("图片不在允许访问的目录中");
  const info = await stat(resolved);
  if (!info.isFile() || info.size > maxBytes) throw new Error("图片过大，请缩小后重试");
  const data = await readFile(resolved);
  if (data.length > maxBytes) throw new Error("图片过大，请缩小后重试");
  const mimeType = data[0] === 0xff && data[1] === 0xd8 ? "image/jpeg" : data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? "image/png" : data.toString("ascii",0,4) === "RIFF" && data.toString("ascii",8,12) === "WEBP" ? "image/webp" : "";
  if (!mimeType) throw new Error("只支持 JPEG、PNG 或 WebP 图片");
  return { data: data.toString("base64"), mimeType };
}

export function createViewImageTool(directories: string[]): ScriptAiTool {
  return { name: "ViewImage", description: "Read an image from an allowed task directory and return its pixels for visual analysis. Use image_path and a standalone query. Does not edit images.",
    parameters: { type: "object", properties: { image_path: { type: "string" }, query: { type: "string" } }, required: ["image_path", "query"], additionalProperties: false },
    execute: async (args, signal) => {
      signal.throwIfAborted();
      if (typeof args.image_path !== "string" || typeof args.query !== "string") throw new Error("图片工具参数无效");
      const image = await readToolImage(args.image_path, directories);
      signal.throwIfAborted();
      return { text: `Image query: ${args.query}`, images: [image] };
    },
  };
}
