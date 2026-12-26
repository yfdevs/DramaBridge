import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const windows = process.platform === "win32";
const binary = windows ? "Scripts/python.exe" : "bin/python";
const flags = ["-E", "-s", "-B", "-X", "utf8"];
// Don't retry a multi-GB download for every drama in the same desktop session.
const cpuFallbacks = new Map<string, string>();

export type Installer = (root: string, signal: AbortSignal, log: (text: string) => void) => Promise<string>;

export function pythonFailure(message: string) {
  const pip = message.match(/pip 安装失败，([^\r\n]+)/)?.[1];
  if (pip) {
    if (/Errno 28\b|WinError 112\b|no space left/i.test(pip)) return new Error("磁盘空间不足，请清理用户目录和临时目录所在磁盘后重试。");
    if (/Errno 13\b|WinError (5|32)\b|permission denied/i.test(pip)) return new Error("依赖目录无写入权限或文件被占用，请关闭占用程序并检查目录权限。");
    if (/CERTIFICATE_VERIFY_FAILED/i.test(pip)) return new Error("下载依赖时证书验证失败，请检查系统时间和网络代理。");
    if (/timed out|ReadTimeout|ConnectionError|Max retries exceeded/i.test(pip)) return new Error("下载依赖时连接中断或超时，请检查网络和代理后重试。");
    return new Error("pip 安装失败，" + pip.replace(/https?:\/\/\S+/gi, "[下载地址]").slice(0, 410));
  }
  if (/Python was not found|Microsoft Store|spawn .*ENOENT/i.test(message))
    return new Error("未找到可用的 Python 3.12，请联网重试自动安装，或安装 64 位 Python 3.12 后重启应用。");
  if (/ModuleNotFoundError|DLL load failed/i.test(message))
    return new Error("字幕擦除依赖未能加载，请检查 Python 环境和系统运行库。\n" + message.slice(-400));
  return new Error(message);
}

function systemCandidates() {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(dir => path.isAbsolute(dir));
  if (windows) dirs.unshift(path.join(homedir(), "AppData/Local/Programs/Python/Python312"));
  return dirs.flatMap(dir => (windows ? ["python.exe", "py.exe"] : ["python3.12", "python3"])
    .map(file => path.join(dir, file)));
}

export async function prepareSubtitleRuntime(options: {
  runtimeRoot: string;
  environmentRoot: string;
  prepareInstaller: Installer;
  progress: (message: string) => void;
  signal?: AbortSignal;
  candidates?: string[];
}) {
  const { runtimeRoot, environmentRoot, progress, signal } = options;
  signal?.throwIfAborted();
  const cwd = path.join(runtimeRoot, "python");
  if (!existsSync(path.join(cwd, "worker.py"))) throw new Error("缺少字幕擦除脚本，请重新安装应用。");
  const env = { ...process.env, UV_PYTHON_INSTALL_DIR: path.join(environmentRoot, "python-runtime") };
  const run = async (file: string, args: string[], timeout = 60000) => {
    // Let an in-progress install finish writing the shared environment.
    signal?.throwIfAborted();
    return (await execute(file, args, { cwd, env, timeout, windowsHide: true, maxBuffer: 8388608 })).stdout.trim();
  };
  const local = path.join(environmentRoot, ".venv", binary);
  const probe = async (file: string) => (await run(file, [...flags, "-c",
    "import av, rapidocr_onnxruntime; from engine import Engine; from setup_runtime import runtime_status, needs_cuda_ocr; " +
    (cpuFallbacks.has(file) ? "state = runtime_status(allow_cpu=True); " : "state = runtime_status(); ") +
    "print('cuda-ocr' if state == 'cuda' and needs_cuda_ocr() else state)",
  ])).split(/\r?\n/).pop();
  const inspect = async (file: string) => existsSync(file) ? probe(file).catch(() => undefined) : undefined;
  const install = async (file: string, args: string[], label: string) => {
    progress(label + "，显卡组件较大");
    const started = Date.now();
    const timer = setInterval(() => {
      progress(`${label}，已用 ${Math.floor((Date.now() - started) / 1000)} 秒`);
    }, 10000);
    try {
      const output = await run(file, [...flags, "setup_runtime.py", ...args], 3600000);
      const fallback = output.match(/^CUDA_FALLBACK cu12[68] (.*)$/m);
      if (fallback) {
        const reason = pythonFailure("pip 安装失败，" + fallback[1]).message;
        cpuFallbacks.set(python, reason);
      }
    } finally {
      clearInterval(timer);
    }
  };

  progress("正在检查字幕擦除环境");
  let python = path.join(runtimeRoot, ".venv", binary);
  let status = await inspect(python);
  if (!status && python !== local) {
    python = local;
    status = await inspect(local);
  }
  let stage = "准备 Python 3.12";
  try {
    const repair = status === "cu128" || status === "cu126";
    if (!status) {
      await mkdir(environmentRoot, { recursive: true });
      let base = "";
      for (const file of new Set(options.candidates ?? systemCandidates())) {
        if (!path.isAbsolute(file) || /[\\/]WindowsApps[\\/]/i.test(file) || !existsSync(file)) continue;
        const launcher = path.basename(file).toLowerCase() === "py.exe" ? ["-3.12"] : [];
        const found = await run(file, [...launcher, "-I", "-X", "utf8", "-c",
          "import sys; print(sys.executable if sys.version_info[:2] == (3,12) and sys.maxsize > 2**32 else '')"],
          8000).catch(() => "");
        if (path.isAbsolute(found) && existsSync(found)) {
          base = found;
          break;
        }
      }
      if (!base) {
        progress("未找到 Python 3.12，正在自动安装到应用数据目录");
        signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(180000);
        const uv = await options.prepareInstaller(environmentRoot, signal ? AbortSignal.any([signal, timeout]) : timeout, progress);
        await run(uv, ["python", "install", "3.12", "--no-bin", "--no-registry"], 600000);
        base = await run(uv, ["python", "find", "--managed-python", "--no-python-downloads", "3.12"]);
      }
      stage = "安装字幕擦除依赖";
      await install(base, [environmentRoot], stage);
      stage = "检查字幕擦除依赖";
      status = await probe(local);
    } else if (repair) {
      stage = "修复字幕擦除 CUDA 版 PyTorch";
      await install(python, ["--repair-cuda", status], stage);
      stage = "复检字幕擦除 CUDA 环境";
      status = await probe(python);
    }
    if (status === "cuda-ocr") {
      try {
        await install(python, ["--install-ocr"], "安装 CUDA 字幕检测组件");
      } catch {
        progress("CUDA 检测组件安装失败，本次使用 CPU 检测字幕");
      }
      status = "cuda";
    }
    if (status === "cpu") {
      progress("CUDA 安装未完成，已验证 CPU 可用，本次擦除会较慢。" + cpuFallbacks.get(python));
    } else if (status !== "cuda" && (repair || status !== "ready")) {
      stage = "复检字幕擦除 CUDA 环境";
      throw new Error("CUDA 版 PyTorch 未能使用 NVIDIA 显卡，请检查驱动和显卡状态后重试。");
    }
    stage = "准备 STTN 字幕模型";
    let modelDir = path.join(runtimeRoot, "models");
    if (!["generator.py", "sttn.pth"].every(file => existsSync(path.join(modelDir, file)))) {
      modelDir = path.join(environmentRoot, "models");
      progress("正在检查并补齐 STTN 字幕模型");
      await run(python, [...flags, "setup_models.py", modelDir], 300000);
    }
    if (status === "cuda") {
      stage = "验证 STTN 显卡推理";
      progress(stage);
      const device = await run(python, [...flags, "setup_runtime.py", "--verify-sttn", modelDir], 120000);
      progress("STTN 推理验证通过 · " + device);
    }
    return { python, modelDir };
  } catch (error) {
    signal?.throwIfAborted();
    const detail = error instanceof Error ? pythonFailure(error.message).message : String(error);
    if (error instanceof Error && error.message.includes("pip 安装失败，"))
      throw new Error(stage + "失败，" + detail);
    const hint = /验证 STTN|复检/.test(stage) ? "请检查 NVIDIA 驱动和可用显存。" : "请检查网络和磁盘空间后重试。";
    throw new Error(stage + "失败，" + hint + "\n" + detail.slice(-500));
  }
}
