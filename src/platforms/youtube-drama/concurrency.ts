export const defaultConcurrency = { download: 5, media: 5, separation: 2, upload: 3 };
export type YoutubeConcurrency = typeof defaultConcurrency;

export const concurrencyFields = [
  { key: "download", title: "网盘下载", max: 5 },
  { key: "media", title: "视频处理", max: 5 },
  { key: "separation", title: "人声分离", max: 3 },
  { key: "upload", title: "视频上传", max: 5 },
] as const;

export function validateConcurrency(value: YoutubeConcurrency): YoutubeConcurrency {
  const result = { ...defaultConcurrency };
  for (const { key, title, max } of concurrencyFields) {
    const count = value?.[key];
    if (!Number.isInteger(count) || count < 1 || count > max)
      throw new Error(`${title}并行数应为 1–${max} 的整数`);
    result[key] = count;
  }
  return result;
}
