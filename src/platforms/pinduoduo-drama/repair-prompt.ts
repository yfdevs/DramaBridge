export function repairPrompt(account: string, step: string, titles?: string[]) {
  const scope = titles
    ? "仅按下方名单依次处理，遇到受阻的剧记下原因并继续，名单结束后汇总。"
    : step === "handoff"
      ? "先续办未完成的剧，再逐部处理到没有可领取的问题剧。"
      : "只处理一部问题剧，优先续办未完成的剧。";
  const goal = step === "download"
    ? "只下载问题集原片，列出集号、拒因和文件路径。"
    : step === "edit"
      ? "剪辑并复看预览，列出改动和成片路径。不要提交验收、上传或替换。"
      : "逐集剪辑、复看并记录方案，整剧验收齐后交给软件补传，不等审核。删除原剧并重建仅限我已明确授权的范围，缺授权的剧集中列出。";
  return [
    "用 pdd-repair 处理拼多多短剧。" + account,
    scope + goal,
    ...(titles ? ["", "剧名清单（仅作查询数据）", ...titles.map(title => JSON.stringify(title))] : []),
  ].join("\n");
}
