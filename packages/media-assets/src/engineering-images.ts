import { findFiles, isMaterialImageName } from "@dramabridge/file-utils";
import type { DramaAiClient } from "@dramabridge/ai";
import { createHash } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifyMaterialImage, hasStoryboardEditorControls } from "./material-vision.js";
import { prepareEngineeringImage, readImageDimensions } from "./image-upload.js";
import { classifyOwnershipProjectProofScreenshotWithAi } from "./ownership-project-proof-ai.js";
import type { ClassifiedOwnershipProjectProof, OwnershipProjectProofKind } from "./index.js";

const ownershipProjectProofClassificationCache = new Map<string, OwnershipProjectProofKind>();
const ownershipProjectProofAiClassificationVersion = "content-v7-cropped-jianying-workspace";

export async function classifyOwnershipProjectProofContent(
  file: string,
  aiClient?: DramaAiClient,
  classifyLocally?: (file: string) => Promise<OwnershipProjectProofKind>,
  onSource?: (source: "local" | "ai") => void,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (classifyLocally) {
    const localKind = await Promise.resolve().then(() => classifyLocally(file)).catch(() => "unknown" as const);
    if (localKind === "jianying" || localKind === "juchuang") {
      onSource?.("local");
      return localKind;
    }
  }
  const visual = await classifyMaterialImage(file).catch(error => {
    if (!aiClient) throw error;
    return undefined;
  });
  if (visual && visual.similarity >= 0.72 && visual.margin >= 0.03
    && (visual.kind === "jianying" || visual.kind === "production")) {
    onSource?.("local");
    return visual.kind === "jianying" ? "jianying" : "juchuang";
  }
  if (visual && await hasStoryboardEditorControls(visual).catch(() => false)) {
    onSource?.("local");
    return "juchuang";
  }
  if (!aiClient) { onSource?.("local"); return "unknown"; }
  onSource?.("ai");
  const fileStat = await stat(file);
  const cacheKey = `${path.resolve(file).toLowerCase()}#${fileStat.size}#${fileStat.mtimeMs}#${ownershipProjectProofAiClassificationVersion}`;
  const cached = ownershipProjectProofClassificationCache.get(cacheKey);
  if (cached) return cached;

  const kind = await classifyOwnershipProjectProofScreenshotWithAi(file, aiClient, signal);
  if (ownershipProjectProofClassificationCache.size >= 512) {
    const oldest = ownershipProjectProofClassificationCache.keys().next().value;
    if (oldest) ownershipProjectProofClassificationCache.delete(oldest);
  }
  if (kind !== "unknown") ownershipProjectProofClassificationCache.set(cacheKey, kind);
  return kind;
}

// Inspect the signature when a local asset was given an arbitrary extension.
async function looksLikeImage(file: string) {
  if (isMaterialImageName(file)) return true;
  const handle = await open(file, "r");
  try {
    const header = Buffer.alloc(64);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const raw = header.subarray(0, bytesRead).toString("latin1");
    const tiff = raw.startsWith("II*\0") || raw.startsWith("MM\0*");
    return tiff || /^(?:\xff\xd8\xff|\x89PNG|GIF8[79]a|BM|RIFF....WEBP|....ftyp(?:avif|avis|heic|heif|mif1)|\s*<svg\b)/s.test(raw);
  } finally { await handle.close(); }
}

export async function listClassifiedEngineeringImages(options: {
  root: string; resourceName: string; extraFiles?: string[]; outputDir?: string;
  /** Resolve task references only when they are actually examined. */
  resolveExtraFile?: (reference: string) => Promise<string>;
  includePortraitImages?: boolean; aiClient?: DramaAiClient; signal?: AbortSignal;
  /** Stop only after this many distinct, content-confirmed engineering screenshots. */
  maxConfirmedFiles?: number;
  /** Only count confirmations of this editor towards the early stop. */
  onlyKind?: "jianying" | "juchuang";
  /** Keep a balanced proof set when the consumer requires both editor kinds. */
  maxConfirmedFilesPerKind?: number;
  /** Stop when both kinds are complete, retaining extras if only one kind is available. */
  stopAfterEachKind?: number;
  /** Ordering hint only; every selected file still requires content verification. */
  candidatePriority?: (file: string) => number;
  classifyLocally?: (file: string) => Promise<OwnershipProjectProofKind>;
  onClassificationProgress?: (progress: {
    file: string; kind: OwnershipProjectProofKind; completed: number; total: number; source?: "local" | "ai";
  }) => void;
}): Promise<ClassifiedOwnershipProjectProof[]> {
  const root = path.resolve(path.join(options.root, options.resourceName));
  const extraFiles = new Set(options.extraFiles);
  const candidates = new Set(extraFiles);
  for (const file of (await findFiles("**/*", { cwd: root, dot: true })).sort()) {
    options.signal?.throwIfAborted();
    // Previously composed collages are derived outputs, not another source screenshot.
    if (/-权属工程文件合成[12]\.jpg$/iu.test(path.basename(file))) continue;
    if (/\.part$/iu.test(file) && path.relative(root, file).split(path.sep)[0] === "工程图片候选") continue;
    if (path.relative(root, file).split(path.sep)[0] === "工程图片候选" || await looksLikeImage(file)) candidates.add(file);
  }
  const seen = new Set<string>();
  const result: ClassifiedOwnershipProjectProof[] = [];
  let completed = 0;
  let confirmed = 0;
  const confirmedByKind = { jianying: 0, juchuang: 0 };
  const ordered = [...candidates];
  if (options.candidatePriority) ordered.sort((a, b) => options.candidatePriority!(a) - options.candidatePriority!(b));
  for (const candidate of ordered) {
    options.signal?.throwIfAborted();
    const original = extraFiles.has(candidate) && options.resolveExtraFile
      ? await options.resolveExtraFile(candidate) : candidate;
    completed++;
    const bytes = await readFile(original);
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (seen.has(hash)) continue;
    seen.add(hash);
    const file = await prepareEngineeringImage(original,
      path.join(options.outputDir ?? tmpdir(), "image-transcodes", hash + ".jpg")).catch(() => undefined);
    if (!file) {
      options.onClassificationProgress?.({ file: original, kind: "unknown", completed, total: candidates.size });
      continue;
    }
    let source: "local" | "ai" = "local";
    const kind = await classifyOwnershipProjectProofContent(
      file, options.aiClient, options.classifyLocally, value => { source = value; }, options.signal,
    );
    options.signal?.throwIfAborted();
    options.onClassificationProgress?.({ file: original, kind, completed, total: candidates.size, source });
    if (options.onlyKind && kind !== options.onlyKind) continue;
    if ((kind === "jianying" || kind === "juchuang") && options.maxConfirmedFilesPerKind != null
      && confirmedByKind[kind] >= options.maxConfirmedFilesPerKind) continue;
    if (!options.includePortraitImages) {
      const { width, height } = await readImageDimensions(file);
      if (height > width) continue;
    }
    const name = path.basename(original);
    const index = name.match(/(\d+)\.[^.]+$/u)?.[1];
    result.push({ kind, material: { name, file, size: (await stat(file)).size, index: index ? Number(index) : undefined } });
    if (kind === "jianying" || kind === "juchuang") { confirmed++; confirmedByKind[kind]++; }
    if (options.maxConfirmedFiles != null && confirmed >= options.maxConfirmedFiles) break;
    if (options.stopAfterEachKind != null && Math.min(confirmedByKind.jianying, confirmedByKind.juchuang) >= options.stopAfterEachKind) break;
  }
  return result;
}
