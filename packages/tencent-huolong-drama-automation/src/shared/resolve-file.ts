import { assetPaths } from "@dramabridge/file-utils";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TencentHuolongRuntimeOptions } from "./types.js";

export async function resolveFile(reference: string, options: TencentHuolongRuntimeOptions) {
  if (!/^(?:https?:\/\/|data:)/i.test(reference)) return reference;
  if (!options.assetDownloadDir) throw new Error("TENCENT_HUOLONG_DRAMA_ASSET_DIR_REQUIRED");

  if (/^data:/i.test(reference)) {
    const response = await fetch(reference);
    const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    const extension = ({
      "application/pdf": ".pdf",
      "image/png": ".png",
      "image/jpeg": ".jpg",
    } as Record<string, string>)[contentType ?? ""] || ".bin";
    const file = path.join(
      assetPaths(options.assetDownloadDir).downloads,
      "fixed",
      `${createHash("sha1").update(reference).digest("hex").slice(0, 16)}${extension}`,
    );
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.from(await response.arrayBuffer()));
    return file;
  }

  const url = new URL(reference);
  if (url.hostname.endsWith(".invalid")) {
    throw new Error(`TENCENT_HUOLONG_DRAMA_MOCK_TASK_FILE_NOT_CONFIGURED: ${url.pathname}`);
  }
  const response = await fetch(reference, {
    redirect: "follow",
    signal: AbortSignal.timeout(120_000),
  }).catch((error) => {
    throw new Error(
      `TENCENT_HUOLONG_DRAMA_ASSET_DOWNLOAD_FAILED: ${reference}; ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  if (!response.ok) throw new Error(`TENCENT_HUOLONG_DRAMA_ASSET_DOWNLOAD_FAILED: HTTP ${response.status}`);
  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const extension = path.extname(new URL(reference).pathname) || ({
    "application/pdf": ".pdf",
    "image/png": ".png",
    "image/jpeg": ".jpg",
  } as Record<string, string>)[contentType ?? ""] || ".bin";
  const file = path.join(
    assetPaths(options.assetDownloadDir).downloads,
    "tasks",
    `${createHash("sha1").update(reference).digest("hex").slice(0, 16)}${extension}`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.from(await response.arrayBuffer()));
  return file;
}
