import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { join, parse } from "node:path";
import { releaseLocalMaterial } from "@dramabridge/media-assets";
import { assertPinduoduoDramaTitle } from "../app/create-drama-result.js";
import { digest, episodeFileName } from "./episode-media.js";
import { episodeNumber } from "./episode-number.js";
import { fullDramaFiles, stageEpisodeFile, type RebuildResources } from "./rebuild-media.js";

type Options = RebuildResources & { log?: (event: string, data: Record<string, unknown>) => void };
type Selection = { dir: string; title: string; count: number; positions: number[] };

export async function stageMissingMasters(options: Options, selection: Selection) {
  const { dir, title, count, positions } = selection;
  assertPinduoduoDramaTitle(title);
  if (!title.trim() || /[/\\\p{Cc}]|^[a-z]:/iu.test(title) || title === "." || title === ".." ||
      !positions.length || new Set(positions).size !== positions.length ||
      positions.some(n => !Number.isSafeInteger(n) || n < 1 || n > count ||
        episodeNumber(title, parse(episodeFileName(title, n)).name) !== n))
    throw Error("网盘缺集的剧名或集号无法安全核对");
  if (!options.resolveFullDrama) throw Error("未配置缺集资源表");
  options.log?.("查询本地资源及飞书缓存", { title, positions });
  const { shareText } = await options.resolveFullDrama(title);
  if (!shareText?.trim()) throw Error("资源表缺少百度网盘链接");
  const cached = options.downloadedOriginal?.(title, shareText);
  let originals: string[] | undefined;
  if (cached) {
    try { originals = await fullDramaFiles(cached, title, count, positions); }
    catch (error) {
      if (!(error instanceof Error && error.message.startsWith("网盘全集缺第")) &&
          (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const parent = join(dir, "missing-masters");
  await mkdir(parent, { recursive: true });
  const download = async () => {
    if (!options.ensureBaiduNetdiskResource) throw Error("未配置百度网盘下载服务");
    options.log?.("百度网盘按集下载", { title, positions });
    return options.ensureBaiduNetdiskResource({
      shareText, resourceName: title, episodeCount: count, episodeDownloadNumbers: positions,
      localEpisodeVideoRoot: join(parent, "source"), downloadEpisodeVideos: true,
      downloadAssetMaterials: false, signal: options.signal,
    });
  };
  const resource = originals ? undefined : await download();
  try {
    if (!originals) {
      if (!resource?.localPath) throw Error("百度网盘未返回缺集目录");
      originals = await fullDramaFiles(resource.localPath, title, count, positions);
    }
    const root = await mkdtemp(join(parent, "batch-"));
    const files = [];
    for (const [index, position] of positions.entries()) {
      options.signal?.throwIfAborted();
      options.log?.("处理缺集母版并检查音视频", { title, position, from: resource ? "网盘" : "本地缓存" });
      const file = await stageEpisodeFile(options, root, title, position, originals[index]!);
      files.push({ file, position, sha: await digest(file) });
    }
    return files;
  } finally {
    if (resource) releaseLocalMaterial(resource);
  }
}

// An original that never existed has no old feed ID. Keep its publish intent
// outside the replacement journal rather than inventing an original ID.
export async function checkMasterReceipts(dir: string, title: string, count: number, order?: string[], edits: { position: number; feedId: string; newId?: string }[] = []) {
  const root = join(dir, "missing-masters");
  const pending = new Set<number>();
  const names = await readdir(root).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names) {
    const match = /^intent-(\d+)\.json$/.exec(name);
    if (!match) continue;
    const position = Number(match[1]);
    const receipt = await readFile(join(root, "receipt-" + position + ".json"), "utf8")
      .then(text => JSON.parse(text)).catch(() => null);
    if (!receipt || receipt.position !== position || receipt.title !== title || receipt.count !== count ||
        typeof receipt.newId !== "string" || !/^\d+$/.test(receipt.newId))
      throw Error("第 " + position + " 集已有补传请求但回执不明确，请核对作品，未重复提交");
    if (order && order[position - 1] !== receipt.newId &&
        !edits.some(ep => ep.position === position && ep.feedId === receipt.newId && ep.newId === order[position - 1]))
      throw Error("第 " + position + " 集过审作品和网盘补传回执不一致，未绑定");
    pending.add(position);
  }
  return pending;
}

export function masterPublication(selection: Selection, files: { position: number; sha: string }[], declaration: number) {
  const { dir, title, count, positions } = selection;
  const root = join(dir, "missing-masters");
  const rows = files.map(({ position, sha }) => ({ position, sha, title, count, declaration, time: Date.now() }));
  if (!rows.length || JSON.stringify(rows.map(row => row.position)) !== JSON.stringify(positions) ||
      ![1,2,3,4].includes(declaration)) throw Error("缺集批次或内容声明异常");
  return {
    async before() {
      for (const row of rows)
        await writeFile(join(root, "intent-" + row.position + ".json"), JSON.stringify(row), { flag: "wx", flush: true });
    },
    async accepted(ids: string[]) {
      if (ids.length !== rows.length || new Set(ids).size !== ids.length || ids.some(id => !/^\d+$/.test(id)))
        throw Error("缺集补传回执异常，请核对作品");
      for (const [i, row] of rows.entries())
        await writeFile(join(root, "receipt-" + row.position + ".json"), JSON.stringify({ ...row, newId: ids[i] }), { flag: "wx", flush: true });
    },
  };
}
