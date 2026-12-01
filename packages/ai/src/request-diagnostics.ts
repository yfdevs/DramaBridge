import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { AiImageInput } from "./types.js";

export type AiImageSource = { name: string; netdiskPath?: string; originalFile?: string };

// These are material provenance records, stored next to the image so they also
// survive a restart and travel through the shared material preparation pipeline.
export async function writeAiImageSource(file: string, source: AiImageSource) {
  const temporary = `${file}.ai-source.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(source), "utf8");
    await rename(temporary, `${file}.ai-source.json`);
    return true;
  } catch {
    // A diagnostic sidecar must never prevent a readable image being used.
    return false;
  } finally { await rm(temporary, { force: true }).catch(() => undefined); }
}

export async function readAiImageSource(file: string): Promise<AiImageSource | undefined> {
  try {
    const value = JSON.parse(await readFile(`${file}.ai-source.json`, "utf8"));
    return typeof value?.name === "string" ? {
      name: value.name,
      netdiskPath: typeof value.netdiskPath === "string" ? value.netdiskPath : undefined,
      originalFile: typeof value.originalFile === "string" ? value.originalFile : undefined,
    } : undefined;
  } catch { return undefined; }
}

export async function copyAiImageSource(input: string, output: string) {
  const source = await readAiImageSource(input);
  await writeAiImageSource(output, source ?? { name: path.basename(input), originalFile: input });
}

function safeUrl(value: string) {
  if (value.startsWith("data:")) return "内嵌图片（省略 Base64 数据）";
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    // Signed links and service URLs can carry credentials in query parameters.
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch { return value; }
}

export async function withAiRequestDiagnostics<T>(
  request: { operation: string; baseURL: string; model: string; prompt: string;
    systemPrompt?: string; images?: readonly AiImageInput[]; parameters: Record<string, unknown> },
  apiKey: string,
  operation: () => Promise<T>,
): Promise<T> {
  try { return await operation(); }
  catch (cause) {
    const images = await Promise.all((request.images ?? []).map(async (image, index) => {
      const file = image.type === "file" ? image.path : image.type === "data-url" ? image.sourceFile : undefined;
      let snapshot: string | undefined;
      if (image.type === "data-url") {
        // Keep the exact converted input, rather than putting a multi-megabyte
        // Base64 string into the backend task's failure reason.
        const match = /^data:(image\/[\w.+-]+);base64,([\s\S]+)$/.exec(image.dataUrl);
        if (match) {
          const bytes = Buffer.from(match[2], "base64");
          const hash = createHash("sha256").update(bytes).digest("hex");
          const directory = path.join(os.tmpdir(), "dramabridge-ai-inputs");
          const extension = ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as Record<string, string>)[match[1]] ?? "image";
          try {
            await mkdir(directory, { recursive: true });
            snapshot = path.join(directory, `${hash}.${extension}`);
            await writeFile(snapshot, bytes);
          } catch { snapshot = undefined; }
        }
      }
      if (file) {
        const source = await readAiImageSource(file);
        return { 序号: index + 1, 文件名: source?.name ?? path.basename(file),
          百度网盘路径: source?.netdiskPath ?? "未记录（本地素材或历史下载）",
          原始本地路径: source?.originalFile, 实际输入本地路径: snapshot ?? file,
          转换前本地路径: image.type === "data-url" ? file : undefined };
      }
      return { 序号: index + 1, 图片链接: image.type === "url" ? safeUrl(image.url) : undefined,
        实际输入本地路径: snapshot, 说明: image.type === "data-url" ? "内嵌图片（省略 Base64 数据）" : undefined };
    }));
    const content = JSON.stringify({ 操作: request.operation, 服务地址: safeUrl(request.baseURL),
      模型: request.model, 请求参数: request.parameters, 输入图片: images,
      服务请求编号: cause && typeof cause === "object" && "request_id" in cause ? cause.request_id : undefined,
      系统提示词: request.systemPrompt, 提示词: request.prompt }, null, 2);
    const redact = (value: string) => apiKey ? value.split(apiKey).join("[已隐藏密钥]") : value;
    const message = cause instanceof Error ? cause.message : String(cause);
    // Preserve SDK status/code/name for callers' existing retry decisions.
    const error = cause instanceof Error ? cause : new Error(message);
    error.message = `${redact(message)}\n【AI 请求内容开始】\n${redact(content)}\n【AI 请求内容结束】`;
    throw error;
  }
}
