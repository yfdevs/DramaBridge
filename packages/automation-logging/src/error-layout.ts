/** Browser-safe formatting shared by task callbacks and error detail surfaces. */
export function splitAiRequestDiagnostics(value: string) {
  const diagnostics: string[] = [];
  const message = value.replace(/【AI 请求内容开始】\r?\n[\s\S]*?\r?\n【AI 请求内容结束】/g, (block) => {
    diagnostics.push(block);
    return "";
  });
  return { message: message.trim(), diagnostics: [...new Set(diagnostics)] };
}

export function formatUserFacingError(value: string): string {
  const normalized = value.replace(/^(?:Error:\s*)+/g, "").trim();
  if (/Python was not found|Microsoft Store.*execution aliases/is.test(normalized))
    return "未找到可用的 Python，Windows 商店快捷方式无法运行脚本。\n处理建议：请联网重试自动安装，或安装 64 位 Python 3.12 后重启应用。";
  if (!normalized) return "操作未完成，未获取到具体原因。\n处理建议：检查任务页面的提示；如仍无法确认，请提供任务编号联系维护人员";
  if (/^[\x00-\x7f]+$/.test(normalized)) {
    const explanation = /fetch failed|network error|ECONNREFUSED|ECONNRESET|ENOTFOUND/i.test(normalized)
      ? "无法连接服务。\n处理建议：检查网络和配置中的服务地址，确认服务可访问后重试。"
      : /timeout|ETIMEDOUT|timed out/i.test(normalized)
        ? "等待页面或服务响应超时。\n处理建议：检查网络及当前页面是否正常加载，再重试。"
        : "操作未能完成，原因尚未确认。\n处理建议：先查看任务页面的提示；如仍无法确认，请提供任务编号和以下详情联系维护人员。";
    return formatErrorMessageLayout(`${explanation}\n技术信息：${normalized}`);
  }
  return formatErrorMessageLayout(normalized);
}

export function formatErrorMessageLayout(value: string): string {
  const { message: withoutDiagnostics, diagnostics } = splitAiRequestDiagnostics(value);
  if (diagnostics.length) {
    return [formatErrorMessageLayout(withoutDiagnostics), ...diagnostics].filter(Boolean).join("\n\n");
  }
  let message = value.replace(/\r\n?/g, "\n").replace(/[\t ]+/g, " ").trim();
  // Historical multi-version reports used one long line with repeated reasons.
  message = message.replace(/失败版本及原因：\s*/g, "\n\n失败版本及原因：\n")
    .replace(/；(?=(?:广告版\d+|付费版)“)/g, "\n");
  const long = message.length > 160 || message.includes("\n");
  if (long) {
    message = message.replace(/([。！？])(?=[\p{Script=Han}])/gu, "$1\n")
      .replace(/[；;]\s*(?=(?:根因|诊断|文件大小|原始文件|服务返回|技术信息|建议|处理建议)[：:])/g, "\n")
      .replace(/\s*（错误码：([^）]+)）\s*$/u, "\n错误码：$1");
  }
  message = message.replace(/候选[：:]\s*([^\n]*(?:\d+\s*[×x]\s*\d+)[^\n]*)/gu, (_match, candidates: string) =>
    `候选图片：\n${candidates.split(/(?<=[)）])、/u).map(item => `- ${item.trim()}`).join("\n")}`);
  if (message.includes("\n")) message = message.replace(/\s*（错误码：([^）]+)）\s*$/u, "\n错误码：$1");
  return message.split("\n").map(line => line.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function formatGroupedFailureReport(summary: string, failures: Array<{ label: string; reason: string }>): string {
  const groups = new Map<string, string[]>();
  for (const { label, reason } of failures) {
    const normalized = formatErrorMessageLayout(reason);
    const labels = groups.get(normalized) ?? [];
    labels.push(label);
    groups.set(normalized, labels);
  }
  return [summary, ...[...groups].map(([reason, labels], index) => [
    groups.size === 1 ? `失败原因（${labels.length} 个版本）：` : `失败原因 ${index + 1}（${labels.length} 个版本）：`,
    reason,
    "受影响版本：",
    ...labels.map(label => `- ${label}`),
  ].join("\n"))].join("\n\n");
}
