import { open } from "node:fs/promises";
import path from "node:path";
import { walkFiles } from "@dramabridge/file-utils";
import { playletDir, releaseLocalMaterial } from "@dramabridge/media-assets";
import { log } from "./logger.js";
import type { ClaimedTencentHuolongDramaTask, TencentHuolongRuntimeOptions } from "./types.js";

const maximumContextCharacters = 24_000;

function decodeText(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true }); }
  catch { return new TextDecoder("gb18030").decode(bytes); }
}

/** Read source evidence without changing the claimed task or its files. */
export async function loadTencentHuolongMetadataContext(
  task: ClaimedTencentHuolongDramaTask,
  options: TencentHuolongRuntimeOptions,
  { localOnly = false } = {},
) {
  if (!options.localMaterialRoot?.trim()) return undefined;
  const directory = playletDir(options.localMaterialRoot, task.originalTitle);
  async function readContext() {
    const files = (await walkFiles(directory).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    })).filter(file => /\.(txt|md)$/iu.test(file)
      && /简介|剧情|梗概|人物|角色|剧本|大纲|分集|故事/u.test(path.relative(directory, file))
      && !/合同|承诺|声明|授权|版权|成本/u.test(path.basename(file)));
    const priority = (file: string) => /简介|梗概|大纲|人物|角色/u.test(path.basename(file)) ? 0 : 1;
    files.sort((a, b) => priority(a) - priority(b) || a.localeCompare(b, "zh-CN", { numeric: true }));
    const sources: Array<{ header: string; text: string }> = [];
    for (const file of files.slice(0, 20)) {
      const handle = await open(file, "r");
      try {
        const bytes = Buffer.alloc(128 * 1024);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        const text = decodeText(bytes.subarray(0, bytesRead)).trim();
        if (text) sources.push({ header: `\n资料文件：${path.basename(file)}\n`, text });
      } finally { await handle.close(); }
    }
    if (!sources.length) return undefined;
    // First-person stories may not name their narrator until a later episode.
    // Share the budget across files instead of dropping every later script.
    const marker = "\n[中间内容省略]\n";
    const overhead = sources.reduce((sum, source) => sum + source.header.length + marker.length + 1, 0);
    const limit = Math.max(1, Math.floor((maximumContextCharacters - overhead) / sources.length));
    const context = sources.map(({ header, text }) => header + (text.length <= limit ? text
      : text.slice(0, Math.ceil(limit / 2)) + marker + text.slice(-Math.floor(limit / 2))) + "\n").join("");
    log(options, "[tencent-huolong-drama] 已读取原始剧情资料，用于核对人名和简介");
    return context.slice(0, maximumContextCharacters);
  }
  const local = await readContext();
  if (local || localOnly) return local;
  const shareText = task.playlet.baiduPanResourceLink?.trim();
  if (!shareText || !options.ensureBaiduNetdiskResource) return undefined;
  log(options, "[tencent-huolong-drama] 剧情信息不足，补取原始剧情文字资料");
  const resource = await options.ensureBaiduNetdiskResource({
    shareText, resourceName: task.originalTitle, localEpisodeVideoRoot: options.localMaterialRoot,
    episodeCount: task.playlet.episodeCount, downloadEpisodeVideos: false,
    downloadAssetMaterials: true, requiredPosterImages: 0, requiredMetadataTextFiles: 1,
  });
  try { return await readContext(); }
  finally { releaseLocalMaterial(resource); }
}
