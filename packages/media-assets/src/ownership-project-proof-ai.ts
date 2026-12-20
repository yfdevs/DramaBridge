import { ownershipProofPrompts, ownershipProofRecheckPrompts } from "@dramabridge/platform-prompts";
import { analyzeImagesAsJson, type DramaAiClient } from "@dramabridge/ai";
import sharp from "sharp";

export type OwnershipProjectProofAiKind = "jianying" | "juchuang" | "unknown";

async function prepareTopLeftImage(file: string, width: number, height: number) {
  const regionWidth = Math.min(width, Math.max(360, Math.round(width * 0.25)));
  const regionHeight = Math.min(height, Math.max(140, Math.round(height * 0.18)));
  return sharp(file, { failOn: "error" })
    .rotate()
    .extract({ left: 0, top: 0, width: regionWidth, height: regionHeight })
    .resize({ width: 1_200, withoutEnlargement: false })
    .flatten({ background: "white" })
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();
}

async function prepareFullImage(file: string) {
  return sharp(file, { failOn: "error" })
    .rotate()
    .resize({ width: 1_600, height: 1_200, fit: "inside", withoutEnlargement: false })
    .flatten({ background: "white" })
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();
}

async function prepareWorkspaceIdentityImage(file: string, width: number, height: number) {
  const left = Math.max(0, Math.round(width * 0.2));
  const top = Math.max(0, Math.round(height * 0.38));
  const regionWidth = Math.max(1, Math.min(width - left, Math.round(width * 0.65)));
  const regionHeight = Math.max(1, Math.min(height - top, Math.round(height * 0.55)));
  return sharp(file, { failOn: "error" })
    .rotate()
    .extract({ left, top, width: regionWidth, height: regionHeight })
    .resize({ width: 1_600, withoutEnlargement: false })
    .flatten({ background: "white" })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}

async function prepareRightWorkspaceImage(file: string, width: number, height: number) {
  const left = Math.max(0, Math.round(width * 0.7));
  return sharp(file, { failOn: "error" })
    .rotate()
    .extract({ left, top: 0, width: width - left, height })
    .resize({ width: 1_200, withoutEnlargement: false })
    .flatten({ background: "white" })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}

function readProofKind(data: Record<string, unknown>): OwnershipProjectProofAiKind {
  if (
    typeof data.isEngineeringScreenshot === "boolean" &&
    (typeof data.jianyingLabelVisible === "boolean" ||
      typeof data.jianyingEditorVisible === "boolean")
  ) {
    if (!data.isEngineeringScreenshot) return "unknown";
    // Cropped screenshots can retain the complete Jianying editing workspace
    // while losing its title bar. Missing branding alone is not another app.
    return data.jianyingLabelVisible === true || data.jianyingEditorVisible === true
      ? "jianying"
      : "juchuang";
  }
  // Accept older model responses during a staged rollout and in existing mocks.
  if (data.kind !== "jianying" && data.kind !== "juchuang" && data.kind !== "unknown") {
    throw new Error("OWNERSHIP_PROJECT_PROOF_AI_RESPONSE_INVALID");
  }
  return data.kind;
}

export async function classifyOwnershipProjectProofScreenshotWithAi(
  file: string,
  aiClient: DramaAiClient,
  signal?: AbortSignal,
): Promise<OwnershipProjectProofAiKind> {
  signal?.throwIfAborted();
  const metadata = await sharp(file, { failOn: "error" }).metadata();
  if (!metadata.width || !metadata.height) return "unknown";

  const swapsOrientation = [5, 6, 7, 8].includes(metadata.orientation ?? 1);
  const width = swapsOrientation ? metadata.height : metadata.width;
  const height = swapsOrientation ? metadata.width : metadata.height;
  if (!width || !height) return "unknown";

  const [fullImage, topLeftImage, workspaceIdentityImage, rightWorkspaceImage] = await Promise.all([
    prepareFullImage(file),
    prepareTopLeftImage(file, width, height),
    prepareWorkspaceIdentityImage(file, width, height),
    prepareRightWorkspaceImage(file, width, height),
  ]);
  try {
    const completion = await analyzeImagesAsJson(aiClient, {
      signal,
      images: [fullImage, topLeftImage, workspaceIdentityImage, rightWorkspaceImage].map(
        (image) => ({
          type: "data-url" as const,
          dataUrl: `data:image/jpeg;base64,${image.toString("base64")}`,
          detail: "high" as const,
        }),
      ),
      ...ownershipProofPrompts,
      maxTokens: 120,
      temperature: 0,
    });
    const kind = readProofKind(completion.data);
    if (kind !== "unknown") return kind;

    // A first pass can miss small software labels or prompt panels. Recheck
    // ambiguous images using the two regions that carry source and edit proof.
    const recheck = await analyzeImagesAsJson(aiClient, {
      signal,
      images: [fullImage, topLeftImage, rightWorkspaceImage].map((image) => ({
        type: "data-url" as const,
        dataUrl: `data:image/jpeg;base64,${image.toString("base64")}`,
        detail: "high" as const,
      })),
      ...ownershipProofRecheckPrompts,
      maxTokens: 120,
      temperature: 0,
    });
    return readProofKind(recheck.data);
  } catch (error) {
    signal?.throwIfAborted();
    const detail = error instanceof Error ? error.message : String(error);
    throw Object.assign(
      new Error(
        `[ownership-project-proof-ai-failed] 无法使用云 AI 识别权属工程截图界面：${file}；${detail}`,
      ),
      { cause: error },
    );
  }
}
