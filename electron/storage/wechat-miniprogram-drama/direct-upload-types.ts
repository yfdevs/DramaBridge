export type WechatMiniProgramDirectUploadTaskState =
  | "queued"
  | "inspecting"
  | "downloading"
  | "processing"
  | "waiting-login"
  | "uploading"
  | "completed"
  | "failed"
  | "interrupted"

export type WechatMiniProgramDirectUploadTask = {
  id: string
  queueOrder: number
  dramaName: string
  shareText: string
  videoProcessing?: "bitrate" | "split"
  splitSeconds?: number
  shareKey: string
  miniProgramId?: string
  miniProgramName?: string
  state: WechatMiniProgramDirectUploadTaskState
  inferredEpisodeCount?: number
  episodeIndexes?: number[]
  localPath?: string
  uploadCompletedCount: number
  uploadTotalCount: number
  uploadAccountLabel?: string
  error?: string
  retryCount: number
  createdAt: string
  updatedAt: string
  startedAt?: string
  finishedAt?: string
}

export type WechatMiniProgramDirectUploadTaskRow = Omit<
  WechatMiniProgramDirectUploadTask,
  | "videoProcessing"
  | "splitSeconds"
  | "inferredEpisodeCount"
  | "miniProgramId"
  | "miniProgramName"
  | "episodeIndexes"
  | "localPath"
  | "uploadAccountLabel"
  | "error"
  | "startedAt"
  | "finishedAt"
> & {
  videoProcessing: "bitrate" | "split" | null
  splitSeconds: number | null
  inferredEpisodeCount: number | null
  miniProgramId: string | null
  miniProgramName: string | null
  episodeIndexesJson: string | null
  localPath: string | null
  uploadAccountLabel: string | null
  error: string | null
  startedAt: string | null
  finishedAt: string | null
}
