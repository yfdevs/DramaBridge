import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { pythonFailure } from "./runtime.js";
export { prepareSubtitleRuntime, type Installer } from "./runtime.js";

export type RemovalResult =
  | { input: string; status: "completed"; output: string; frames: number; repairedFrames: number; devices?: string[]; fallback?: string | null }
  | { input: string; status: "skipped"; reason: string }
  | { input: string; status: "failed"; error: string };

export type RemovalProgress = {
  index: number;
  frames: number;
  total: number;
  fps: number;
  device: string;
  detector?: string;
  encoder?: string;
};

function packageRoot() {
  return fileURLToPath(new URL("../", import.meta.url));
}

export function resolvePython(root = packageRoot()) {
  const binary = process.platform === "win32" ? "Scripts/python.exe" : "bin/python";
  const local = path.join(root, ".venv", binary);
  return existsSync(local) ? local : "python";
}

export async function removeSubtitles(
  videos: readonly string[],
  options: {
    python?: string;
    modelDir?: string;
    runtimeRoot?: string;
    outputDir?: string;
    includeClean?: boolean;
    signal?: AbortSignal;
    onCompleted?: (count: number) => void;
    onProgress?: (event: RemovalProgress) => void;
  } = {},
): Promise<RemovalResult[]> {
  if (!videos.length) return [];
  options.signal?.throwIfAborted();
  const root = options.runtimeRoot ?? packageRoot();
  const worker = path.join(root, "python", "worker.py");
  const python = options.python ?? resolvePython(root);
  const child = spawn(python, ["-E", "-s", "-B", "-X", "utf8", worker, "--stdin"], {
    windowsHide: true,
  });
  const results: RemovalResult[] = [];
  let protocolError: unknown;
  let stderr = "";
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const event: RemovalResult | { progress: RemovalProgress } = JSON.parse(line);
      if ("progress" in event) {
        options.onProgress?.(event.progress);
      } else {
        results.push(event);
        options.onCompleted?.(results.length);
      }
    } catch (error) {
      protocolError ??= error;
    }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-8192);
  });
  const stop = () => { child.kill(); };
  options.signal?.addEventListener("abort", stop, { once: true });
  await new Promise<void>((resolve, reject) => {
    child.once("error", error => reject(pythonFailure(error.message)));
    child.stdin.once("error", error => { if (!options.signal?.aborted) reject(error); });
    child.once("close", (code) => {
      if (options.signal?.aborted) reject(options.signal.reason);
      else if (code === 0) resolve();
      else reject(pythonFailure(stderr.trim() || "字幕擦除进程异常退出"));
    });
    const { modelDir, outputDir, includeClean } = options;
    child.stdin.end(JSON.stringify({ videos, modelDir, outputDir, includeClean, progress: !!options.onProgress }));
  }).finally(() => options.signal?.removeEventListener("abort", stop));
  if (protocolError) throw protocolError;
  if (results.length !== videos.length) throw new Error("字幕擦除返回的结果数量不完整");
  return results;
}
