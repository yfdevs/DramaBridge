import { z } from "zod";
import type { KuaishouDramaHttpClient } from "./http-client.js";

const responseSchema = z.object({
  code: z.number(),
  msg: z.string().nullish(),
  data: z.object({ imagesJson: z.array(z.unknown()).nullish() }).passthrough().nullish(),
});
const coverSchema = z.object({
  version: z.number().int().positive(),
  kind: z.enum(["drama", "episode"]),
  url: z.string().url().refine((url) => /^https?:\/\//i.test(url)),
});

export async function loadKuaishouUploadedCovers(client: KuaishouDramaHttpClient, dramaId: number) {
  if (!client.get) return undefined;
  try {
    const response = responseSchema.parse(await client.get(
      `/dramaAiRpa/kuaishou/dramaExtraInfo/images/detailByDramaId?dramaId=${dramaId}`,
    ));
    if (response.code !== 0) throw new Error(response.msg || `业务错误 ${response.code}`);
    const covers: z.infer<typeof coverSchema>[] = [];
    const keys = new Set<string>();
    for (const item of response.data?.imagesJson ?? []) {
      // Legacy unversioned material is not a per-version user override.
      if (!item || typeof item !== "object" || !("version" in item)) continue;
      const cover = coverSchema.parse(item);
      const key = `${cover.version}:${cover.kind}`;
      if (keys.has(key)) throw new Error(`重复版本封面 ${key}`);
      keys.add(key);
      covers.push(cover);
    }
    return covers;
  } catch (cause) {
    throw new Error("KUAISHOU_DRAMA_COVER_IMAGES_FAILED: 无法读取最新版本封面，已停止上传，避免使用错误图片", { cause });
  }
}
