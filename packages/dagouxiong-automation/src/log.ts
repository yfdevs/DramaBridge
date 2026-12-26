export type StudioLog = (level: "info" | "warn" | "error", message: string) => void;

export function studioMessage(value: unknown) {
  return (value instanceof Error ? value.message : String(value))
    .replace(/(?:authorization|api[-_ ]?key|access[-_ ]?token)["']?\s*[:=]\s*["']?(?:bearer\s+)?[^\s,"'&]+/gi, "[已隐藏]")
    .replace(/\b(?:Bearer\s+|sk-)[\w.+/-]+/gi, "[已隐藏]")
    .replace(/https?:\/\/[^\s]+/gi, "[接口地址]")
    .slice(0, 1200);
}

export function stageLogger(log: StudioLog) {
  let last = "", time = 0;
  return (message: string) => {
    const stage = /^(擦除第 \d+\/\d+ 段|安装.*?，已用|正在读取第|切片完成|后台切片完成)/.exec(message)?.[1];
    if (stage && last === stage && Date.now() - time < 15000) return;
    last = stage || message;
    time = Date.now();
    log("info", message);
  };
}
