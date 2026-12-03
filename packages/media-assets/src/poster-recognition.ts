import { compareMaterialImages, assessNamedPoster } from "./material-vision.js";
export type PosterCandidate = { name: string; file: string; width?: number; height?: number };
const proofName = /截图|截屏|证明|工程|制作记录|生成记录|创作记录|制作过程|生成过程|创作过程|第\s*\d+\s*集|screenshot|screen[ _-]?shot|proof/iu;
const characterName = /角色|头像|avatar|人物形象|主形象|演员头像/iu;
const coverName = /封面|海报|漫剧封(?:[-_\s（(]|$)|(?:^|[^a-z])(?:cover|poster)(?:[^a-z]|$)/iu;

export function isDedicatedPosterDirectory(name: string) {
  return coverName.test(name) && !/截图|截屏|权属|所属文件|工程|版权|证明|角色|人物|场景|道具|screenshot|proof/iu.test(name);
}

export function isPosterRatioName(name: string, allowTitlePrefix = false): boolean {
  if (/^(?:(?:横[版板]|竖[版板])?(?:封面|海报)?[-_\s]*)?(?:3\s*[:：∶x×比]\s*4|4\s*[:：∶x×比]\s*3|9\s*[:：∶x×比]\s*16|16\s*[:：∶x×比]\s*9|2\s*[:：∶x×比]\s*3|3\s*[:：∶x×比]\s*2|7\s*[:：∶x×比]\s*10|10\s*[:：∶x×比]\s*7)\s*\.[^.]+$/iu.test(name)) return true;
  return allowTitlePrefix && /(?:^|[^\d])(?:3\s*[:：∶x×比]\s*4|4\s*[:：∶x×比]\s*3|9\s*[:：∶x×比]\s*16|16\s*[:：∶x×比]\s*9|2\s*[:：∶x×比]\s*3|3\s*[:：∶x×比]\s*2|7\s*[:：∶x×比]\s*10|10\s*[:：∶x×比]\s*7)\s*\.[^.]+$/iu.test(name);
}

export function isExplicitPosterFileName(name: string) {
  return coverName.test(name) || isPosterRatioName(name);
}

export async function selectLandscapePosterReference(candidates: PosterCandidate[], root: string, title: string) {
  const ranked = candidates.filter(file => (file.width ?? 0) > (file.height ?? 0)
    && !proofName.test(file.name) && !/授权|版权|承诺函|身份证|证书|印章/u.test(file.name))
    .sort((a, b) => b.width! * b.height! - a.width! * a.height! || a.file.localeCompare(b.file));
  for (const candidate of ranked) {
    if (await assessNamedPoster(candidate.file, title, root)) return candidate.file;
  }
  return undefined;
}

export function isResourceTitleImageName(name: string, resourceNames: readonly string[]): boolean {
  const normalize = (value: string) => value.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
  const stem = name.replace(/\.[^.]+$/, "");
  const variant = stem.replace(/(?:[-_—–]|[（(])\s*\d{1,2}[）)]?\s*$/u, "");
  return resourceNames.some(title => normalize(title).length >= 2
    && [stem, variant].some(value => normalize(value) === normalize(title)));
}

/** Names are the fast path. Anonymous images need visual and title evidence. */
export async function recognizePosterCandidates<T extends PosterCandidate>(
  candidates: T[], options: { root: string; title: string; namedDirectoryFiles?: Set<string> },
): Promise<T[]> {
  const usable = candidates.filter(file => (file.width ?? 0) > 0 && (file.height ?? 0) > 0
    && !proofName.test(file.name) && !characterName.test(file.name));
  const labelled = usable.filter(file => isExplicitPosterFileName(file.name)
    || isResourceTitleImageName(file.name, [options.title]) || options.namedDirectoryFiles?.has(file.file));
  const orientation = (file: T) => Math.sign(file.width! - file.height!);
  const ranked = [];
  for (const file of labelled) {
    const match = await assessNamedPoster(file.file, options.title, options.root);
    if (match) ranked.push({ file, ...match });
  }
  const verified = ranked.filter(candidate => candidate.verified);
  // Multiple labelled covers can have stylized, unreadable titles.
  const pool = verified.length || ranked.length < 2 ? verified : ranked;
  const named = pool.sort((a, b) =>
    Number(b.image.height > b.image.width) - Number(a.image.height > a.image.width)
    || b.image.width * b.image.height - a.image.width * a.image.height
    || (b.image.sharpness ?? 0) - (a.image.sharpness ?? 0)
    || a.file.file.localeCompare(b.file.file, "zh-CN", { numeric: true })
  ).map(candidate => candidate.file);
  const checked = new Set(labelled);
  const covered = new Set(named.map(orientation));
  const remaining = usable.filter(file => !checked.has(file) && !covered.has(orientation(file)));
  if (!remaining.length) return named;
  const result = await compareMaterialImages(remaining.map(file => file.file), options);
  const posters = result.posters;
  const selected = new Set([posters.portrait?.file, posters.landscape?.file]);
  const found = [...named, ...remaining.filter(file => selected.has(file.file))];
  if (!found.length && result.errors.length)
    throw new Error(`[poster-recognition-failed] 封面识别未完成：${result.errors[0].message}`);
  return found;
}
