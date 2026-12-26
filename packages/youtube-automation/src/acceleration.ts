import path from "node:path";
import { access, rename, statfs } from "node:fs/promises";

type Execute = (stage: string, executable: string, args: string[], timeout?: number) => Promise<string>;

/** Only managed Windows environments are eligible. Never replace the working CPU installation. */
export async function selectYoutubeCuda(options: {
  python: string;
  sourceDirectory: string;
  scratch: string;
  execute: Execute;
  networkExecute: Execute;
  probeAt: (directory: string, script: string) => Promise<string>;
  log: (line: string) => void;
  signal: AbortSignal;
}) {
  const { python, execute, log, signal } = options;
  const script = path.join(options.sourceDirectory, "app", "acceleration.py");
  const plan = JSON.parse(await execute("检测 NVIDIA 驱动", python, [script, "--plan"], 60000)) as Plan;
  if (plan.backend !== "cuda") {
    if (plan.reason) log(plan.reason);
    return;
  }
  const current = JSON.parse(await execute("检查现有人声分离设备", python, [script, "--probe"], 60000)) as Probe;
  if (current.device !== "cpu" || !current.torch_available) return;
  const wheel = plan.packages?.[0];
  if (!wheel || !/^torch==[\d.]+\+cu\d+$/.test(wheel) || !plan.index)
    throw new Error("缺少兼容的 CUDA 安装包");
  const target = path.resolve(path.dirname(python), "..", wheel.replace("torch==", "cuda-"));
  const cached = await access(path.join(target, "torch", "__init__.py")).then(() => true, () => false);
  const candidate = cached ? target : path.join(options.scratch, "cuda");
  if (!cached) {
    const space = await statfs(options.scratch);
    if (space.bavail * space.bsize < 8 * 1024 ** 3) throw new Error("GPU 组件安装空间不足，请至少预留 8 GB");
    await options.networkExecute(`正在准备 GPU 加速（${wheel}），首次下载可能需要几分钟`, python, [
      "-m", "pip", "install", "--target", candidate, "--no-deps", "--only-binary=:all:",
      "--retries", "2", "--timeout", "60", "--index-url", plan.index, wheel,
    ], 30 * 60_000);
  }
  signal.throwIfAborted();
  const probe = JSON.parse(await options.probeAt(candidate, script)) as Probe;
  if (probe.backend !== "cuda" || probe.device !== "cuda" || probe.model_check === "failed")
    throw new Error(`CUDA 运算或人声模型验证失败：${probe.errors.join("；")}`);
  signal.throwIfAborted();
  if (!cached) await rename(candidate, target);
  log(`已启用 GPU 人声分离：${probe.name ?? "NVIDIA"}，PyTorch ${probe.torch_version}`);
  return target;
}
type Plan = { backend: string; reason?: string; index?: string; sdk?: string[]; packages?: string[] };
type Probe = { torch_available?: boolean; backend?: string; device: string; errors: string[]; model_check?: string; torch_version?: string; name?: string };

/** Use the Python hardware policy for both standalone and desktop installs. */
export async function prepareYoutubeAcceleration(options: {
  signal?: AbortSignal;
  python: string;
  sourceDirectory: string;
  execute: Execute;
  networkExecute: Execute;
  log: (message: string) => void;
}) {
  const { python, execute, networkExecute, log } = options;
  const script = path.join(options.sourceDirectory, "app", "acceleration.py");
  const plan = JSON.parse(await execute("检测 AI 加速硬件", python, [script, "--plan"], 60_000)) as Plan;
  if (!["cpu", "cuda", "rocm", "xpu"].includes(plan.backend)) throw new Error("无法识别 AI 加速安装方案");
  if (plan.reason) log(plan.reason);
  if (plan.backend === "cpu") {
    log("未匹配 GPU 安装方案，将实测人声分离设备");
  } else {
    const current = JSON.parse(await execute("检查现有 AI 加速", python, [script, "--probe"], 60_000)) as Probe;
    if (current.device !== "cpu" && current.backend === plan.backend) {
      log(`复用已实测可用的 ${plan.backend} AI 运行时：${current.torch_version}`);
    } else {
      if (!plan.packages?.length) throw new Error("AI 加速安装方案缺少运行时依赖");
      const pip = ["-m", "pip", "install", "--upgrade", "--retries", "2", "--timeout", "30"];
      try {
        if (plan.sdk?.length) await networkExecute("安装 AMD AI 加速组件", python, [...pip, ...plan.sdk]);
        await networkExecute(`安装 ${plan.backend.toUpperCase()} 版 PyTorch`, python, [
          ...pip, ...(plan.index ? ["--index-url", plan.index] : []), ...plan.packages,
        ]);
      } catch (error) {
        options.signal?.throwIfAborted();
        log(`GPU 组件安装失败，将继续安装基础依赖并实测可用设备：${String(error)}`);
      }
    }
  }
  return async () => {
    const probe = JSON.parse(await execute("实测 AI 加速算子及本地模型", python, [script, "--probe", "--model"], 180_000)) as Probe;
    if (probe.torch_available === false || probe.model_check === "failed")
      throw new Error(`人声分离运行时实测未通过：${probe.errors.join("；")}`);
    log(`人声分离实际设备：${probe.device}${probe.name ? " / " + probe.name : ""}；PyTorch ${probe.torch_version ?? "不可用"}`);
    for (const error of probe.errors) log(`AI 加速检测：${error}`);
    if (plan.backend !== "cpu" && probe.device === "cpu")
      log("GPU 加速不可用，已通过 CPU 运算检查，人声分离速度会较慢。");
  };
}
