import { setTimeout as sleep } from "node:timers/promises";
import PQueue from "p-queue";
import { httpClient } from "../api/http-client.js";
import { fetchDramaAiRpaDetailApi } from "../api/drama-ai-rpa.js";
import type { AccountTaskPageItem } from "../api/task.js";
import { createLogger, runWithLogContext } from "../shared/logger.js";
import { prepareWechatMaterials, type MaterialHost, type MaterialTask } from "./material-preparation.js";

type Row = AccountTaskPageItem & { rpaPayloadJson?: unknown; versionNo?: number; updateTime?: string };
const logger = createLogger("studio-materials");

function fields(raw: unknown): Record<string, unknown> {
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function readMaterialTask(row: Row): Promise<MaterialTask> {
  const payload = fields(row.rpaPayloadJson);
  const playlet = { ...payload, ...fields(payload.playlet) };
  let originalTitle = row.originalTitle?.trim();
  if ((!playlet.baiduPanResourceLink || !playlet.episodeCount || !originalTitle) && row.dramaId) {
    const detail = await fetchDramaAiRpaDetailApi(String(row.dramaId));
    const data = fields(detail.data?.dataJson);
    const source = { ...data, ...fields(data.playlet) };
    originalTitle ||= String(data.originalTitle || source.name || "").trim();
    playlet.baiduPanResourceLink ||= source.baiduPanResourceLink;
    playlet.episodeCount ||= source.episodeCount;
  }
  return {
    accountTaskId: row.id, videoAccountId: row.videoAccountId, originalTitle: originalTitle ?? "",
    shareText: typeof playlet.baiduPanResourceLink === "string" ? playlet.baiduPanResourceLink.trim() : "",
    episodeCount: Number(playlet.episodeCount),
  };
}

function reason(error: unknown) {
  return (error instanceof Error ? error.message : String(error))
    .replace(/https?:\/\/[^\s]+/gi, "[链接]").replace(/(?:提取码|pwd)\s*[:：=]?\s*\w+/gi, "[已隐藏]").slice(0, 800);
}

// Read READY tasks without moving them to UPLOADING. The normal claim/report
// lifecycle belongs to publishing and must not run for a material-only job.
export class MaterialWorker {
  private readonly queue = new PQueue({ concurrency: 1 });
  private readonly seen = new Map<number, string>();

  constructor(private readonly host: MaterialHost) {}

  async scan(videoAccountId: string, signal: AbortSignal, enabled: () => boolean) {
    for (let page = 1; enabled() && !signal.aborted; page++) {
      const response = await httpClient.post<{ code: number; msg?: string; data?: { total: number; data: Row[] } }>(
        "/dramaAiRpa/accountTask/page", { page, pageSize: 100, videoAccountId, rpaStatus: "READY" });
      if (response.code !== 0) throw new Error(response.msg || "读取视频号任务失败");
      const rows = response.data?.data ?? [];
      for (const row of rows) {
        if (signal.aborted || !enabled()) return;
        if (row.rpaStatus !== "READY" || row.videoAccountId !== videoAccountId || !row.id) continue;
        const version = [row.versionNo, row.updateTime, row.dramaId, row.originalTitle].join("|");
        if (this.seen.get(row.id) === version) continue;
        await this.queue.add(async () => {
          if (!enabled() || signal.aborted) return;
          await runWithLogContext({ videoAccountId, accountTaskId: row.id }, async () => {
            const label = "视频号材料 · " + (row.originalTitle || row.id) + " · ";
            try {
              logger.info(label + "读取待处理任务，仅准备材料");
              const task = await readMaterialTask(row);
              const result = await prepareWechatMaterials(task, this.host,
                (level, message) => logger[level](label + message), signal);
              logger.info(label + "已准备完成，未上传，后台状态保持不变", {
                episodeCount: result.episodeVideos.length, jianying: result.jianying,
                juchuang: result.juchuang, aiProductionVideo: result.aiProductionVideo,
              });
            } catch (error) {
              if (signal.aborted) return;
              logger.error(label + "准备失败，修复后重启服务可续做。" + reason(error));
            }
            this.seen.set(row.id, version);
          });
        }, { signal });
      }
      if (!rows.length || page * 100 >= (response.data?.total ?? 0)) break;
    }
  }

  async run(id: string, signal: AbortSignal, enabled: () => boolean, interval: number) {
    while (!signal.aborted) {
      try {
        if (enabled()) await this.scan(id, signal, enabled);
      } catch (error) {
        if (!signal.aborted) logger.error("读取视频号待处理任务失败，" + reason(error));
      }
      await sleep(interval, undefined, { signal }).catch(() => {});
    }
  }

  drain() { return this.queue.onIdle(); }
}
