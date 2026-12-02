import Store from "electron-store";
import { shell } from "electron";
import { z } from "zod";
import { mkdir, rename, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PinduoduoDramaRuntimeOptions } from "@dramabridge/pinduoduo-drama-automation";
import type { RepairSettings, RepairState } from "../../../src/platforms/pinduoduo-drama/repair-service";
import { trpcIpc } from "../../ipc";
import { getPinduoduoRepairTable, pinduoduoRepairTableUrl } from "./repair-folio";
import { editRepairRecord, repairRows, upsertRepairVideos } from "./repair-table";


const defaults: RepairSettings = { enabled: false, intervalMinutes: 30, accountIds: [], batchPages: 20 };
type Saved = { settings: RepairSettings; checkpoints: RepairState["checkpoints"]; lastSuccessAt: string; catalogs: Record<string, import("@dramabridge/pinduoduo-drama-automation").PinduoduoRepairCatalog> };
let store: Store<Saved>;
function saved() { return store ??= new Store<Saved>({ name: "pinduoduo-drama-repair", defaults: { settings: defaults, checkpoints: {}, lastSuccessAt: "", catalogs: {} } }); }

// Accounts may collect concurrently, but Folio revisions must be committed in order.
let folioWriteQueue: Promise<unknown> = Promise.resolve();
export const collectPinduoduoRepairInBackground: NonNullable<PinduoduoDramaRuntimeOptions["backgroundMaintenance"]> = async (context, options) => {
  const id = options.accountPhone;
  if (!id || !options.signal) throw new Error("后台采集缺少账号或服务停止信号");
  const signal = options.signal;
  const table = await getPinduoduoRepairTable();
  const { collectPinduoduoRejectedVideos } = await import("@dramabridge/pinduoduo-drama-automation");
  for (const pass of ["recent", "backfill"] as const) {
    signal.throwIfAborted();
    const previous = saved().get("checkpoints")[id];
    const checkpoint = previous?.source === "reviewed-dramas" ? previous : undefined;
    await collectPinduoduoRejectedVideos(options, {
      startPage: pass === "recent" ? 1 : Math.max(1, (checkpoint?.nextPage ?? 1) - 1),
      maxPages: pass === "recent" ? 5 : 20, signal,
      onProgress: () => undefined,
      catalog: saved().get("catalogs")[id],
      onCatalog: catalog => saved().set("catalogs", { ...saved().get("catalogs"), [id]: catalog }),
      onPage: async (videos, progress) => {
        signal.throwIfAborted();
        if (pass === "backfill" && progress.page > 1 && checkpoint?.creatorUid && checkpoint.creatorUid !== progress.creatorUid) {
          saved().set("checkpoints", { ...saved().get("checkpoints"), [id]: { nextPage: 1, creatorUid: progress.creatorUid, updatedAt: new Date().toISOString() } });
          throw new Error("创作者已变化，历史采集将从首页重新开始");
        }
        const write = folioWriteQueue.then(async () => {
          signal.throwIfAborted();
          await upsertRepairVideos(table, videos);
          if (pass === "backfill") saved().set("checkpoints", { ...saved().get("checkpoints"), [id]: { nextPage: progress.nextPage, creatorUid: progress.creatorUid, updatedAt: new Date().toISOString(), source: "reviewed-dramas" } });
        });
        folioWriteQueue = write.catch(() => undefined);
        await write;
      },
    }, context);
  }
  saved().set("lastSuccessAt", new Date().toISOString());
};

export function registerPinduoduoRepairHandlers(deps: { outputRoot: () => string }) {
  trpcIpc.handle("pinduoduo-drama:repair:open-table", async () => { await shell.openExternal(await pinduoduoRepairTableUrl()); });
  trpcIpc.handle("pinduoduo-drama:repair:list", async (_event, input: unknown) => {
    const filter = z.object({ search: z.string().max(300).optional(), status: z.string().max(30).optional(), offset: z.number().int().min(0).optional() }).parse(input ?? {});
    const rows = repairRows(await (await getPinduoduoRepairTable()).read());
    const summary: Record<string, number> = {};
    for (const row of rows) { const status = row.fields["处理状态"] || "待分析"; summary[status] = (summary[status] ?? 0) + 1; }
    const selected = rows.filter(row => (!filter.status || row.fields["处理状态"] === filter.status) && (!filter.search || ["视频标题", "视频ID", "归属主体", "拒绝原因"].some(key => row.fields[key]?.includes(filter.search!))));
    return { rows: selected.slice(filter.offset ?? 0, (filter.offset ?? 0) + 25).map(({ id, fields }) => {
      const file = join(deps.outputRoot(), "repair-videos", `${fields["视频ID"]}.mp4`);
      return { id, fields: { ...fields, ...(existsSync(file) ? { 本地视频文件: file } : {}) } };
    }), total: selected.length, summary };
  });
  trpcIpc.handle("pinduoduo-drama:repair:edit", async (_event, input: unknown) => {
    const parsed = z.object({ key: z.string().min(1), values: z.record(z.string(), z.string().max(30000)) }).parse(input);
    await editRepairRecord(await getPinduoduoRepairTable(), parsed.key, parsed.values);
  });
  const downloading = new Set<string>();
  trpcIpc.handle("pinduoduo-drama:repair:download", async (_event, input: unknown) => {
    const key = z.string().regex(/^\d+$/).parse(input);
    if (downloading.size) throw new Error("正在下载视频，请等待当前下载完成");
    downloading.add(key);
    try {
      const table = await getPinduoduoRepairTable();
      const record = repairRows(await table.read()).find(row => row.fields["视频ID"] === key);
      if (!record) throw new Error("记录不存在，请刷新");
      const raw = record.fields["视频链接"]!;
      const url = new URL(raw);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !/(^|\.)(pddpic\.com|pddugc\.com)$/.test(url.hostname)) throw new Error("不是有效的拼多多视频地址，请重新采集此账号");
      // HTTPS is the same media endpoint used by the platform preview.
      url.protocol = "https:";
      const root = deps.outputRoot();
      if (!root) throw new Error("请先配置运行数据目录");
      const directory = join(root, "repair-videos");
      await mkdir(directory, { recursive: true });
      const destination = join(directory, `${record.fields["视频ID"]}.mp4`);
      const temporary = `${destination}.${randomUUID()}.part`;
      const { downloadReviewVideo } = await import("@dramabridge/pinduoduo-drama-automation");
      try { await downloadReviewVideo(url.href, temporary, AbortSignal.timeout(120000)); await rename(temporary, destination); }
      catch (error) { await unlink(temporary).catch(() => undefined); throw error; }
      return destination;
    } finally { downloading.delete(key); }
  });
}
