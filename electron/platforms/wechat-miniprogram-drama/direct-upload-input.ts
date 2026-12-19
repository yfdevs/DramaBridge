import { createHash } from "node:crypto"

export type DirectUploadCreateInput = {
  videoProcessing?: "bitrate" | "split"
  splitSeconds?: number
  dramaName?: string
  shareText?: string
  miniProgramId?: string
  miniProgramIds?: string[]
}

export function prepareDirectUploadTasks(
  input: DirectUploadCreateInput,
  accounts: ReadonlyArray<{ id: string; name: string }>,
) {
  const dramaName = String(input.dramaName ?? "").trim()
  const shareText = String(input.shareText ?? "").trim()
  if (!dramaName) throw new Error("请填写剧目名称")
  if (!shareText) throw new Error("请粘贴百度网盘分享内容")
  if (!/https?:\/\/pan\.baidu\.com\/s\//i.test(shareText)) {
    throw new Error("分享内容中没有找到有效的百度网盘链接")
  }
  const { videoProcessing, splitSeconds } = input
  if (videoProcessing !== undefined && videoProcessing !== "bitrate" && videoProcessing !== "split")
    throw new Error("视频处理方式无效")
  if (videoProcessing === "split" && (typeof splitSeconds !== "number" || !Number.isInteger(splitSeconds) || splitSeconds < 1 || splitSeconds > 3600))
    throw new Error("请填写 1–3600 的整数秒数")
  const ids = input.miniProgramIds ?? (input.miniProgramId ? [input.miniProgramId] : [])
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !id.trim())) {
    throw new Error("请至少选择一个目标小程序")
  }
  const shareKey = createHash("sha256").update(shareText).digest("hex").slice(0, 24)
  // Validate the entire selection before persisting any task. Repeated IDs
  // produce one task, while each distinct account has its own upload progress.
  return [...new Set(ids.map(id => id.trim()))].map(id => {
    const account = accounts.find(account => account.id === id)
    if (!account) throw new Error("所选小程序已失效，请刷新小程序列表后重新选择")
    return {
      dramaName, shareText, shareKey, miniProgramId: account.id, miniProgramName: account.name,
      videoProcessing, splitSeconds: videoProcessing === "split" ? splitSeconds : undefined,
    }
  })
}
