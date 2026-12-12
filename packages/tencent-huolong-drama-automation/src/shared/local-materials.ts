import { walkFiles } from "@dramabridge/file-utils";
import { resolveFile } from "./resolve-file.js";
import path from "node:path";
import {
  listLocalOwnershipMaterials,
  listClassifiedEngineeringImages,
  validateLocalEpisodeVideos,
} from "@dramabridge/media-assets";
import { log } from "./logger.js";
import type { ClaimedTencentHuolongDramaTask, TencentHuolongRuntimeOptions } from "./types.js";

export function materialRoot(options: TencentHuolongRuntimeOptions) {
  const root = options.localMaterialRoot?.trim();
  if (!root) throw new Error("请先配置腾讯火龙漫剧本地素材目录");
  return root;
}

export async function validateEpisodeVideos(task: ClaimedTencentHuolongDramaTask, options: TencentHuolongRuntimeOptions) {
  await validateLocalEpisodeVideos({
    localEpisodeVideoRoot: materialRoot(options),
    resourceName: task.originalTitle,
    episodeCount: task.playlet.episodeCount,
  });
}

const supportedDocumentExtensions = new Set([".pdf", ".png", ".jpg", ".jpeg"]);

export const minimumTencentHuolongProductionProcessFiles = 8;

function productionImagePriority(file: string, resourceDirectory: string) {
  const name = path.basename(file);
  if (/权属工程文件\d/iu.test(name)) return 2;
  if (/剪映|capcut|剧创|AI生成|AI制作|生成记录|提示词|制作过程|工程/iu.test(name)) return 0;
  if (/第\s*\d+\s*集/u.test(name)) return 1;
  // Download normalization puts every image, including posters and characters,
  // in this generic directory. Its name is not evidence of process content.
  const directories = path.dirname(path.relative(resourceDirectory, file)).split(path.sep)
    .filter(directory => directory !== "工程图片候选").join("/");
  return /工程|剪映|capcut|生成记录|提示词|制作过程/iu.test(directories) ? 1 : 2;
}

export async function classifyTencentHuolongProductionImages(
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
  maxConfirmedFiles?: number,
) {
  const classified = await listClassifiedEngineeringImages({
    root: materialRoot(options), resourceName: task.originalTitle,
    extraFiles: [...new Set(task.playlet.productionProcessFiles)],
    resolveExtraFile: reference => resolveFile(reference, options),
    aiClient: options.aiClient, outputDir: options.assetDownloadDir, includePortraitImages: true,
    maxConfirmedFiles,
    maxConfirmedFilesPerKind: maxConfirmedFiles == null ? undefined : 4,
    candidatePriority: file => productionImagePriority(file, path.join(materialRoot(options), task.originalTitle)),
    onClassificationProgress: ({ file, kind }) => log(options,
      `制作截图内容识别：${file} → ${kind === "jianying" ? "剪映" : kind === "juchuang" ? "剧创" : "非工程图或未确认"}`),
  });
  const groups = {
    jianying: classified.filter(item => item.kind === "jianying").map(item => item.material.file),
    juchuang: classified.filter(item => item.kind === "juchuang").map(item => item.material.file),
  };
  log(options, `工程图分类完成：剪映 ${groups.jianying.length} 张，剧创 ${groups.juchuang.length} 张`);
  return groups;
}

export async function resolveTencentHuolongProductionProcessFiles(
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
) {
  const { jianying, juchuang } = await classifyTencentHuolongProductionImages(task, options, minimumTencentHuolongProductionProcessFiles);
  return [...jianying, ...juchuang];
}

async function localFiles(
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
  matches: (normalizedPath: string) => boolean,
) {
  const resourceDir = path.join(materialRoot(options), task.originalTitle);
  const files = await walkFiles(resourceDir);
  return files.filter((file) => (
    supportedDocumentExtensions.has(path.extname(file).toLowerCase())
    && matches(file.replace(/\s+/g, "").toLowerCase())
  )).sort((left, right) => left.localeCompare(right, "zh-CN", { numeric: true }));
}

function assertFiles(label: string, files: string[], minimum: number) {
  if (files.length < minimum) {
    throw new Error(`TENCENT_HUOLONG_DRAMA_MATERIAL_COUNT_INVALID: ${label}至少需要${minimum}个，实际=${files.length}`);
  }
}

export function validateTencentHuolongTaskMaterialReferences(
  task: ClaimedTencentHuolongDramaTask,
) {
  // The cost analysis document is business data supplied by the task API. Unlike
  // posters, episodes and project screenshots, it cannot be derived from the
  // netdisk resource, so reject the task before starting a potentially large download.
  const missing = [
    task.playlet.costAnalysisFiles.length < 1
      ? `成本配置分析（承诺函）至少需要1个，实际=${task.playlet.costAnalysisFiles.length}`
      : null,
  ].filter((message): message is string => Boolean(message));
  if (missing.length > 0) {
    throw new Error(`TENCENT_HUOLONG_DRAMA_TASK_MATERIAL_INVALID: ${missing.join("；")}`);
  }
}

export async function prepareTencentHuolongRequiredMaterials(
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
) {
  validateTencentHuolongTaskMaterialReferences(task);
  await validateEpisodeVideos(task, options);
  if (task.playlet.costAnalysisFiles.length === 0) {
    task.playlet.costAnalysisFiles = await localFiles(
      task,
      options,
      (file) => /成本配置|制作成本/.test(file) && path.extname(file) === ".pdf",
    );
  }
  if (task.playlet.copyrightProofFiles.length === 0) {
    const proofFiles = await localFiles(
      task,
      options,
      (file) => /版权证明|权属文件|制作协议|授权协议|授权链|权利声明/.test(file),
    );
    task.playlet.copyrightProofFiles = proofFiles.length > 0
      ? proofFiles
      : (await listLocalOwnershipMaterials({
          root: materialRoot(options), resourceName: task.originalTitle, includePortraitImages: true,
        })).slice(0, 2).map((file) => file.file);
  }
  task.playlet.productionProcessFiles = await resolveTencentHuolongProductionProcessFiles(task, options);

  assertFiles("成本配置分析（承诺函）", task.playlet.costAnalysisFiles, 1);
  assertFiles("版权证明文件", task.playlet.copyrightProofFiles, 1);
  assertFiles("生成过程和工程文件截图", task.playlet.productionProcessFiles, minimumTencentHuolongProductionProcessFiles);
}
