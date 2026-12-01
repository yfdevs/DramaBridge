import { inspectImageGeneration } from "./image-forensics.js";
import { createHash } from "node:crypto";

export type PosterCandidate = { name: string; file: string; width?: number; height?: number };
const proofName = /截图|截屏|证明|工程|制作记录|生成记录|创作记录|制作过程|生成过程|创作过程|第\s*\d+\s*集|screenshot|screen[ _-]?shot|proof/iu;
const characterName = /角色|头像|avatar|人物形象|主形象|演员头像/iu;
const coverName = /封面|海报|漫剧封(?:[-_\s（(]|$)|(?:^|[^a-z])(?:cover|poster)(?:[^a-z]|$)/iu;

export function isPosterRatioName(name: string, allowTitlePrefix = false): boolean {
  if (/^(?:(?:横[版板]|竖[版板])?(?:封面|海报)?[-_\s]*)?(?:3\s*[:：x×比]\s*4|4\s*[:：x×比]\s*3|9\s*[:：x×比]\s*16|16\s*[:：x×比]\s*9|2\s*[:：x×比]\s*3|3\s*[:：x×比]\s*2|7\s*[:：x×比]\s*10|10\s*[:：x×比]\s*7)\s*\.[^.]+$/iu.test(name)) return true;
  return allowTitlePrefix && /(?:^|[^\d])(?:3\s*[:：x×比]\s*4|4\s*[:：x×比]\s*3|9\s*[:：x×比]\s*16|16\s*[:：x×比]\s*9|2\s*[:：x×比]\s*3|3\s*[:：x×比]\s*2|7\s*[:：x×比]\s*10|10\s*[:：x×比]\s*7)\s*\.[^.]+$/iu.test(name);
}

export function isGeneratedPosterFileName(name: string): boolean {
  return /^(?:ChatGPT[ _]+(?:Image|图像)[ _]+\d{4}|Gemini_Generated_Image_|DALL[·.]?E[ _-]+\d{4}|TT[ _]+Image[ _]+\d+(?:\.\d+)*[_ -]\d{10,})/iu.test(name);
}

export function isResourceTitleImageName(name: string, resourceNames: readonly string[]): boolean {
  const normalize = (value: string) => value.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
  const stem = name.replace(/\.[^.]+$/, "");
  const variant = stem.replace(/(?:[-_—–]|[（(])\s*\d{1,2}[）)]?\s*$/u, "");
  return resourceNames.some(title => normalize(title).length >= 2
    && [stem, variant].some(value => normalize(value) === normalize(title)));
}

/** Shared local selection for discovered/downloaded candidates, including mixed proof folders. */
export async function recognizePosterCandidates<T extends PosterCandidate>(candidates: T[], allowPortraitFallback = true, allowGeneratorNames = false, resourceNames: readonly string[] = []): Promise<T[]> {
  const usable = candidates.filter(file => !proofName.test(file.name) && !characterName.test(file.name)
    && (file.width ?? 0) > 0 && (file.height ?? 0) > 0);
  const named = usable.filter(file => coverName.test(file.name) || isPosterRatioName(file.name, allowGeneratorNames));
  if (named.length) return named;
  const generated: T[] = [];
  const screenshots = new Set<string>();
  for (const file of usable) {
    const evidence = await inspectImageGeneration(file.file).catch(() => undefined);
    if (evidence?.screenshot) screenshots.add(file.file);
    if (evidence && evidence.score >= 85 && !evidence.screenshot) generated.push(file);
  }
  const titled = usable.filter(file => !screenshots.has(file.file) && isResourceTitleImageName(file.name, resourceNames)
    && Math.min(file.width!, file.height!) >= 300
    && file.width! / file.height! >= 0.5 && file.width! / file.height! <= 2);
  if (titled.length) return titled;
  if (generated.length) return generated;
  // A generator filename is only a hint. Enable it in explicitly labelled
  // mixed cover folders, never for arbitrary engineering/character directories.
  if (allowGeneratorNames) {
    const generatorNamed = usable.filter(file => !screenshots.has(file.file) && isGeneratedPosterFileName(file.name)
      && Math.min(file.width!, file.height!) >= 300
      && file.width! / file.height! >= 0.5 && file.width! / file.height! <= 2);
    if (generatorNamed.length) return generatorNamed;
  }
  if (!allowPortraitFallback) return [];
  const portraits = usable.filter(file => !screenshots.has(file.file) && file.height! > file.width!);
  const coverRatioPortraits = portraits.filter(file => file.width! >= 300
    && Math.abs(file.width! / file.height! - 3 / 4) <= 0.0075);
  if (coverRatioPortraits.length) {
    // Pick one 3:4 cover reproducibly so polling and retries cannot switch covers.
    const sorted = [...coverRatioPortraits].sort((left, right) => left.file.localeCompare(right.file));
    const seed = createHash("sha256").update(JSON.stringify(sorted.map(file => file.file))).digest().readUInt32BE(0);
    return [sorted[seed % sorted.length]];
  }
  return portraits.length === 1 ? portraits : [];
}
