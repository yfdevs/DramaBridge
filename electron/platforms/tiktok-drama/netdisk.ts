import type { TableSnapshot } from "@dramabridge/folio";
import { emitIpcEvent, trpcIpc } from "../../ipc";
import { openFolioPath } from "../../integrations/folio";
import { FeishuTaskRunner } from "../../integrations/feishu/task-runner";
import { openAutomationDatabase } from "../../storage/database";
import { FeishuTaskRepository } from "../../storage/feishu-tasks";
import { transferTiktokDramaNetdiskVideos } from "../baidu-netdisk";
import { readTransferTable } from "./folio-template";
import { getTiktokTransferTable } from "./folio";
import { createValidatedStore } from "../../core/config-store";
import { configuredRpaBackend } from "../shared/configured-rpa-backend";
import { TransferRunner, type TransferCheckpoint } from "../shared/transfer-runner";

const channel = "tiktok-drama:netdisk";
let runner: FeishuTaskRunner<TableSnapshot> | undefined;
let database: ReturnType<typeof openAutomationDatabase>["database"] | undefined;

export async function stopTiktokNetdiskTransfer() {
  await runner?.stop();
  database?.close();
  database = undefined;
}

export function registerTiktokNetdiskHandlers(readConfig: () => { netdiskPollSeconds: string }) {
  const legacy = createValidatedStore<{ checkpoint: TransferCheckpoint | null }>({
    name: "tiktok-drama-transfer-reports", defaults: { checkpoint: null },
  });
  const transfer = ({ title, shareText, episodeCount, onProgress }: Parameters<typeof transferTiktokDramaNetdiskVideos>[0]) =>
    transferTiktokDramaNetdiskVideos({ title, shareText, episodeCount, onProgress });
  const workspace = () => runner?.status() ?? {
    running: false, stopping: false, phase: "idle", completed: 0, failed: 0,
    message: "打开 Folio 表格，填写剧名、集数和原百度链接，然后点击开始。",
  };
  trpcIpc.handle(`${channel}:open-table`, async () => {
    const table = await getTiktokTransferTable();
    await openFolioPath(`/sheets/${encodeURIComponent(table.documentId)}`);
  });
  trpcIpc.handle(`${channel}:workspace`, workspace);
  trpcIpc.handle(`${channel}:start`, () => {
    if (runner?.status().stopping) throw new Error("正在停止，请等待当前剧目完成");
    if (runner?.status().running) return workspace();
    database ??= openAutomationDatabase().database;
    const pollSeconds = Math.max(10, Number(readConfig().netdiskPollSeconds) || 30);
    runner = new FeishuTaskRunner<TableSnapshot>({
      label: "TikTok 转存", resultColumn: "单层文件夹链接", statusColumn: "状态",
      includeVersions: false, episodeRatio: 1, plainLink: true,
      url: "", sheet: "", pollSeconds, transfer,
      tables: {
        read: async () => {
          if (legacy.get("checkpoint")) {
            const previous = new TransferRunner({
              platform: "tiktok-drama", backend: configuredRpaBackend(), pollSeconds, transfer,
              journal: { load: () => legacy.get("checkpoint") ?? undefined, save: value => legacy.set("checkpoint", value ?? null) },
              changed: () => {},
            });
            await previous.flush();
          }
          return readTransferTable(await getTiktokTransferTable());
        },
        writeCells: async (snapshot, row, cells) => (await getTiktokTransferTable()).writeCells(snapshot, row, cells),
      },
      journal: new FeishuTaskRepository(database, "tiktok-drama-folio"),
      changed: () => emitIpcEvent(`${channel}:changed`),
    });
    runner.start();
    return workspace();
  });
  trpcIpc.handle(`${channel}:pause`, async () => { await runner?.stop(); return workspace(); });
}
