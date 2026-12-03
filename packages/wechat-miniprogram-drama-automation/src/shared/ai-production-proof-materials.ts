import { listClassifiedEngineeringImages, listLocalAiProductionProofFiles } from "@dramabridge/media-assets";
import { prepareUploadFiles } from "../automation/upload/upload-helpers.js";
import { resolveFromRoot } from "./config.js";
import { getWechatMiniProgramRuntimeSettings } from "./runtime-settings.js";
import type { Config } from "./types.js";

export const wechatAiProductionProofRequirements = {
  minimumFiles: 1,
} as const;

export async function prepareWechatAiProductionProofMaterials(
  config: Config,
  options: { allowMissing?: boolean } = {},
): Promise<string[]> {
  if (!(config.playlet.aiContent ?? true)) {
    config.playlet.aiProductionProofFiles = [];
    return [];
  }

  const taskFiles = config.playlet.aiProductionProofFiles?.filter(Boolean) ?? [];
  if (taskFiles.length > 0) {
    const resolvedTaskFiles = await prepareUploadFiles(
      taskFiles,
      resolveFromRoot,
      `${config.playlet.name}-ai-production-proof`,
    );
    if (resolvedTaskFiles.length > 0) {
      config.playlet.aiProductionProofFiles = resolvedTaskFiles;
      return resolvedTaskFiles;
    }
  }

  const localEpisodeVideoRoot = getWechatMiniProgramRuntimeSettings().localEpisodeVideoRoot.trim();
  const query = { root: localEpisodeVideoRoot, resourceName: config.originalTitle };
  const classified = await listClassifiedEngineeringImages({ ...query, includePortraitImages: true });
  const localFiles = classified.filter(item => item.kind === "juchuang").map(item => item.material);
  if (!localFiles.length) {
    const documents = await listLocalAiProductionProofFiles(query);
    localFiles.push(...documents.filter(item => /\.pdf$/iu.test(item.file)));
  }
  if (localFiles.length < wechatAiProductionProofRequirements.minimumFiles) {
    if (options.allowMissing) {
      config.playlet.aiProductionProofFiles = [];
      return [];
    }
    throw new Error(
      `[ai-production-proof-invalid] 开启AI内容声明后必须上传AI制作证明；` +
        `领取任务字段无可用文件，且本地未识别到剧创工程图或 AI 制作证明 PDF；` +
        `扫描目录=${localEpisodeVideoRoot}`,
    );
  }

  config.playlet.aiProductionProofFiles = [localFiles[0].file];
  return config.playlet.aiProductionProofFiles;
}
