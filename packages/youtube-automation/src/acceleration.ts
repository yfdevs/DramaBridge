import path from "node:path";

type Execute = (stage: string, executable: string, args: string[], timeout?: number) => Promise<string>;
type Plan = { backend: string; reason?: string; index?: string; sdk?: string[]; packages?: string[] };
type Probe = { backend?: string; device: string; errors: string[]; model_check?: string; torch_version?: string; name?: string };

/** Use the Python hardware policy for both standalone and desktop installs. */
export async function prepareYoutubeAcceleration(options: {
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
    log("当前硬件使用 CPU 人声分离；视频硬件编码单独检测");
  } else {
    const current = JSON.parse(await execute("检查现有 AI 加速", python, [script, "--probe"], 60_000)) as Probe;
    if (current.device !== "cpu" && current.backend === plan.backend) {
      log(`复用已实测可用的 ${plan.backend} AI 运行时：${current.torch_version}`);
    } else {
      if (!plan.packages?.length) throw new Error("AI 加速安装方案缺少运行时依赖");
      const pip = ["-m", "pip", "install", "--upgrade", "--retries", "2", "--timeout", "30"];
      if (plan.sdk?.length) await networkExecute("安装 AMD AI 加速组件", python, [...pip, ...plan.sdk]);
      await networkExecute(`安装 ${plan.backend.toUpperCase()} 版 PyTorch`, python, [
        ...pip, ...(plan.index ? ["--index-url", plan.index] : []), ...plan.packages,
      ]);
    }
  }
  return async () => {
    const probe = JSON.parse(await execute("实测 AI 加速算子及本地模型", python, [script, "--probe", "--model"], 180_000)) as Probe;
    log(`人声分离实际设备：${probe.device}${probe.name ? " / " + probe.name : ""}；PyTorch ${probe.torch_version ?? "不可用"}`);
    for (const error of probe.errors) log(`AI 加速检测：${error}`);
    if (plan.backend !== "cpu" && (probe.device === "cpu" || probe.backend !== plan.backend || probe.model_check === "failed"))
      throw new Error(`已安装 ${plan.backend.toUpperCase()} 运行时，但 GPU 实测未通过，请检查显卡驱动后重新准备环境：${probe.errors.join("；")}`);
  };
}
