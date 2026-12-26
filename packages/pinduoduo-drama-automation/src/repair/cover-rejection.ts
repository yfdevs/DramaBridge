// Treat only an explicit title refusal as final. A banner about the relationship
// between the cover and title, or a missing receipt, is not a refusal to save.
export function rejectedCoverTitle(message?: string) {
  const reason = message?.trim().replace(/^封面修复未完成[：:]\s*/, "");
  return reason && /^(?:短剧名称|短剧标题|剧名)不符合要求(?:[，,。！!；;\s]|$)/.test(reason) ? reason : undefined;
}

export function titleRejectionNote(reason: string) {
  return "剧名需修改，已暂停本剧自动处理。平台提示：" + reason;
}
