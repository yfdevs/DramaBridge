// Audit banners may be nested in detail metadata, independently of feed audit.
// Only audit-related fields are considered; plot text and video captions are data.
export function detailAuditAlerts(detail: Record<string, unknown>) {
  const alerts: string[] = [];
  const visit = (value: unknown, depth = 0) => {
    if (depth > 4) return;
    if (typeof value === "string" && value.trim()) alerts.push(value.trim());
    else if (Array.isArray(value)) value.forEach(item => visit(item, depth + 1));
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) {
      if (/(reason|tip|message|msg|reject|fail|warn|audit)/i.test(key)) visit(item, depth + 1);
    }
  };
  for (const [key, value] of Object.entries(detail)) {
    if (key !== "feed_list" && (key === "tips" || key === "tip_title" ||
      /(reject|fail|warn|audit.*(?:reason|tip|message)|alert)/i.test(key))) visit(value);
  }
  return [...new Set(alerts)];
}
export function coverAuditIssue(alerts: string[]) {
  return alerts.filter(text => /封面|海报/.test(text) && /不符|不通过|未通过|驳回|拒绝|违规|修改|更换|模糊|低清|不清|不适|问题|失败|涉嫌|建议/.test(text)).join("；") || undefined;
}
