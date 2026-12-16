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
import { editRepairRecord, repairRows } from "./repair-table";


const defaults: RepairSettings = { enabled: false, intervalMinutes: 30, accountIds: [], batchPages: 20 };
type Saved = { settings: RepairSettings; checkpoints: RepairState["checkpoints"]; lastSuccessAt: string; catalogs: Record<string, import("@dramabridge/pinduoduo-drama-automation").PinduoduoRepairCatalog> };
let store: Store<Saved>;
function saved() { return store ??= new Store<Saved>({ name: "pinduoduo-drama-repair", defaults: { settings: defaults, checkpoints: {}, lastSuccessAt: "", catalogs: {} } }); }

export async function refreshRepairPlayback(fields: Record<string, string>, signal: AbortSignal,
  runtimeFor: (phone: string) => PinduoduoDramaRuntimeOptions & { userDataDir: string }) {
  const catalogs = Object.entries(saved().get("catalogs"));
  const matches = catalogs.filter(([, catalog]) => catalog.topics.some(topic => topic.title === fields["剧名"]));
  const candidates = matches.length ? matches : catalogs;
  if (candidates.length !== 1) throw new Error("无法唯一确定此剧的采集账号，请先更新该剧的采集目录");
  const [phone, catalog] = candidates[0]!;
  const runtime = runtimeFor(phone);
  const { acquirePinduoduoAccountBrowser, readRepairPlayback } = await import("@dramabridge/pinduoduo-drama-automation");
  signal.throwIfAborted();
  const browser = await acquirePinduoduoAccountBrowser(runtime.userDataDir, runtime);
  try { return await readRepairPlayback(browser.context, catalog.creatorUid, fields["视频ID"]!, fields["发布时间"] || "", signal); }
  finally { await browser.release(); }
}

type RepairVideo = import("@dramabridge/pinduoduo-drama-automation").PinduoduoRepairVideo;
export type VisitRepairVideo = (video: RepairVideo, refresh: () => Promise<string>) => Promise<boolean>;
export async function visitRepairWorks(runtime: PinduoduoDramaRuntimeOptions, signal: AbortSignal,
  visit: VisitRepairVideo, onProgress: (message: string) => void) {
  const phone = runtime.accountPhone!;
  const { collectPinduoduoRejectedVideos } = await import("@dramabridge/pinduoduo-drama-automation");
  await collectPinduoduoRejectedVideos({ ...runtime, signal }, {
    signal, startPage: 1, maxPages: Number.MAX_SAFE_INTEGER, onProgress, visit,
    catalog: saved().get("catalogs")[phone],
    onCatalog: catalog => saved().set("catalogs", { ...saved().get("catalogs"), [phone]: catalog }),
    onPage: async () => undefined,
  });
}

export function registerPinduoduoRepairHandlers(deps: { outputRoot: () => string }) {
  trpcIpc.handle("pinduoduo-drama:repair:open-table", async () => { await shell.openExternal(await pinduoduoRepairTableUrl()); });
  trpcIpc.handle("pinduoduo-drama:repair:list", async (_event, input: unknown) => {
    const filter = z.object({ search: z.string().max(300).optional(), status: z.string().max(30).optional(), offset: z.number().int().min(0).optional() }).parse(input ?? {});
    const rows = repairRows(await (await getPinduoduoRepairTable()).read());
    const summary: Record<string, number> = {};
    for (const row of rows) { const status = row.fields["处理状态"] || "待分析"; summary[status] = (summary[status] ?? 0) + 1; }
    const selected = rows.filter(row => (!filter.status || (row.fields["处理状态"] || "待分析") === filter.status) && (!filter.search || ["视频标题", "视频ID", "归属主体", "拒绝原因"].some(key => row.fields[key]?.includes(filter.search!))));
    return { rows: selected.slice(filter.offset ?? 0, (filter.offset ?? 0) + 25).map(({ id, fields }) => {
      const file = join(deps.outputRoot(), "repair-videos", `${fields["视频ID"]}.mp4`);
      return { id, fields: { ...fields, ...(existsSync(file) ? { 本地视频文件: file } : {}) } };
    }), total: selected.length, summary };
  });
  trpcIpc.handle("pinduoduo-drama:repair:edit", async (_event, input: unknown) => {
    const parsed = z.object({ key: z.string().min(1), values: z.record(z.string(), z.string().max(30000)) }).parse(input);
    await editRepairRecord(await getPinduoduoRepairTable(), parsed.key, parsed.values);
  });
  trpcIpc.handle("pinduoduo-drama:repair:requeue", async (_event, input: unknown) => {
    const key = z.string().regex(/^\d+$/).parse(input);
    const table = await getPinduoduoRepairTable();
    const snapshot = await table.read();
    const row = repairRows(snapshot).find(record => record.fields["视频ID"] === key);
    if (!row || !["待人工复核", "处理失败", "待修改"].includes(row.fields["处理状态"]!)) throw new Error("当前状态无法重新分析，请刷新记录");
    const saved = await table.client.updateRecords(table.worksheetId, [{ rowNumber: row.number, values: { 处理状态: "待分析" } }], { expectedWorksheetRevision: snapshot.revision });
    if (saved.conflicts.length) throw new Error("任务记录已更新，请刷新后重试");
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
