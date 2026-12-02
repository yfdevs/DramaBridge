export type PinduoduoUploadCheckpoint = { manifest?: unknown; uploadedBatchCount?: number; totalBatchCount?: number; pendingPublishBatch?: number | null };
export type PinduoduoCheckpointUpgrade = { method: "legacy-metadata" | "platform-prefix"; previousManifest: string; checkedAt: string; topicId?: string; videoIds?: string[] };
export type PinduoduoUploadPlanOptions = {
  legacyManifest: string;
  batchSize: number;
  verifyLegacy?: (checkpoint: PinduoduoUploadCheckpoint) => Promise<{ topicId: string; videoIds: string[]; checkedAt: string }>;
};
export const CONTENT_MANIFEST_PREFIX = "sha256-content-v2:";

/** Content manifests never fall back to names/timestamps or platform counts. */
export async function checkPinduoduoUploadCheckpoint(previous: PinduoduoUploadCheckpoint, total: number, manifest: string, options?: PinduoduoUploadPlanOptions): Promise<PinduoduoCheckpointUpgrade | undefined> {
  if (!previous.uploadedBatchCount && !previous.pendingPublishBatch) return;
  if (previous.totalBatchCount !== total) throw new Error(`素材批次划分已变化：原${previous.totalBatchCount}批，当前${total}批，请人工核对`);
  if (previous.manifest === manifest) return;
  if (previous.pendingPublishBatch) throw new Error("存在待确认发布批次，禁止更换素材断点");
  if (typeof previous.manifest === "string" && previous.manifest.startsWith(CONTENT_MANIFEST_PREFIX)) throw new Error("视频内容、文件顺序或分批设置已变化，不能沿用旧上传断点，请人工核对");
  if (!options || !/^[a-f0-9]{64}$/i.test(String(previous.manifest)) || !new RegExp(`^${CONTENT_MANIFEST_PREFIX}[a-f0-9]{64}$`).test(manifest)) {
    throw new Error("素材或批次已变化，请人工核对");
  }
  const previousManifest = previous.manifest as string;
  if (previousManifest === options.legacyManifest) return { method: "legacy-metadata", previousManifest, checkedAt: new Date().toISOString() };
  if (!options.verifyLegacy) throw new Error("旧版素材时间指纹已变化，缺少平台发布记录核对，不能自动续传");
  const proof = await options.verifyLegacy(previous);
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1 || proof.videoIds.length !== (previous.uploadedBatchCount ?? 0) * options.batchSize || !/^\d+$/.test(proof.topicId) || !proof.videoIds.length || proof.videoIds.some(id => !/^\d+$/.test(id)) || new Set(proof.videoIds).size !== proof.videoIds.length || !Number.isFinite(Date.parse(proof.checkedAt))) throw new Error("平台断点核对证据不完整，未更新断点");
  return { method: "platform-prefix", previousManifest, ...proof };
}
