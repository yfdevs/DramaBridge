import { createConfiguredAiClient, getConfiguredAiImageModel, getConfiguredAiCoverGenerationRetryAttempts } from "../../global-app-config";
import { ensureBaiduNetdiskShareDownloaded, kuaishouRecreationMaterialRoot, uploadKuaishouRecreationVersion, transferKuaishouRecreationVideos } from "../baidu-netdisk";
import { createRecreationBundleTransfer, createRecreationCoverRecovery } from "./recreation-bundle-workflow";

export const recoverKuaishouRecreationCovers = createRecreationCoverRecovery({ kuaishouRecreationMaterialRoot, uploadKuaishouRecreationVersion });

export const transferKuaishouRecreationBundle = createRecreationBundleTransfer({
  createConfiguredAiClient, getConfiguredAiImageModel, getConfiguredAiCoverGenerationRetryAttempts,
  ensureBaiduNetdiskShareDownloaded, kuaishouRecreationMaterialRoot, uploadKuaishouRecreationVersion, transferKuaishouRecreationVideos,
});
