import type { TableSnapshot } from "@dramabridge/folio";
import { emitIpcEvent, trpcIpc } from "../../ipc";
import { openFolioPath } from "../../integrations/folio";
import { FeishuTaskRunner } from "../../integrations/feishu/task-runner";
import { openAutomationDatabase } from "../../storage/database";
import { FeishuTaskRepository } from "../../storage/feishu-tasks";
import { transferTiktokDramaNetdiskVideos } from "../baidu-netdisk";
import { readTiktokTasks } from "./folio-template";
import { getTiktokTransferTable } from "./folio";
import { createValidatedStore } from "../../core/config-store";
import { configuredRpaBackend } from "../shared/configured-rpa-backend";
import { TransferRunner, type TransferCheckpoint } from "../shared/transfer-runner";

import {
  parseTiktokRecreationModes,
  tiktokRecreationModes,
  type TiktokRecreationMode,
  type TiktokRecreationWorkspace,
} from "../../../src/platforms/tiktok-drama/recreation-types";
import type { FeishuRunnerState } from "../../../src/platforms/feishu/task-types";

const channel = "tiktok-drama:netdisk";
const runners: Partial<Record<TiktokRecreationMode, FeishuTaskRunner<TableSnapshot>>> = {};
let database: ReturnType<typeof openAutomationDatabase>["database"] | undefined;

export async function stopTiktokNetdiskTransfer() {
  await Promise.all(Object.values(runners).map((runner) => runner.stop()));
  database?.close();
  database = undefined;
}

export function registerTiktokNetdiskHandlers(readConfig: () => { netdiskPollSeconds: string }) {
  const legacy = createValidatedStore<{ checkpoint: TransferCheckpoint | null }>({
    name: "tiktok-drama-transfer-reports",
    defaults: { checkpoint: null },
  });
  const idle = (): FeishuRunnerState => ({
    running: false,
    stopping: false,
    phase: "idle",
    completed: 0,
    failed: 0,
    message: "打开对应的 Folio 表格，填写剧名、全剧集数和原百度链接，然后点击开始。",
  });
  const workspace = (): TiktokRecreationWorkspace => {
    const modes = {
      "100": runners["100"]?.status() ?? idle(),
      "60": runners["60"]?.status() ?? idle(),
    };
    const states = Object.values(modes);
    const active =
      states.find((state) => state.phase === "processing" || state.phase === "writing") ??
      states.find((state) => state.running) ??
      states.find((state) => state.current) ??
      modes["100"];
    return {
      ...active,
      modes,
      running: states.some((state) => state.running),
      stopping: states.some((state) => state.stopping),
      completed: states.reduce((sum, state) => sum + state.completed, 0),
      failed: states.reduce((sum, state) => sum + state.failed, 0),
    };
  };
  trpcIpc.handle(`${channel}:open-table`, async (_event, value?: unknown) => {
    const [mode] = parseTiktokRecreationModes(value === undefined ? undefined : [value]);
    const table = await getTiktokTransferTable(mode);
    await openFolioPath(`/sheets/${encodeURIComponent(table.documentId)}`);
  });
  trpcIpc.handle(`${channel}:workspace`, workspace);
  trpcIpc.handle(`${channel}:start`, (_event, value?: unknown) => {
    const modes = parseTiktokRecreationModes(value);
    if (workspace().stopping) throw new Error("正在停止，请等待当前剧目完成");
    database ??= openAutomationDatabase().database;
    const pollSeconds = Math.max(10, Number(readConfig().netdiskPollSeconds) || 30);
    for (const mode of modes) {
      if (runners[mode]?.status().running) continue;
      const transfer = (input: Parameters<typeof transferTiktokDramaNetdiskVideos>[0]) =>
        transferTiktokDramaNetdiskVideos({ ...input, recreation: mode === "60" });
      const runner = new FeishuTaskRunner<TableSnapshot>({
        label: `TikTok 二创 ${mode}%`,
        resultColumn: "单层文件夹链接",
        statusColumn: "状态",
        includeVersions: false,
        episodeRatio: mode === "60" ? 0.6 : 1,
        plainLink: true,
        url: "",
        sheet: "",
        pollSeconds,
        transfer,
        tables: {
          read: async () => {
            if (mode === "100" && legacy.get("checkpoint")) {
              const previous = new TransferRunner({
                platform: "tiktok-drama",
                backend: configuredRpaBackend(),
                pollSeconds,
                transfer,
                journal: {
                  load: () => legacy.get("checkpoint") ?? undefined,
                  save: (value) => legacy.set("checkpoint", value ?? null),
                },
                changed: () => {},
              });
              await previous.flush();
            }
            return readTiktokTasks(await getTiktokTransferTable(mode), mode);
          },
          writeCells: async (snapshot, row, cells) =>
            (await getTiktokTransferTable(mode)).writeCells(snapshot, row, cells),
        },
        journal: new FeishuTaskRepository(
          database,
          mode === "100" ? "tiktok-drama-folio" : "tiktok-drama-folio-60",
        ),
        changed: () => emitIpcEvent(`${channel}:changed`),
      });
      runners[mode] = runner;
      runner.start();
    }
    return workspace();
  });
  trpcIpc.handle(`${channel}:pause`, async () => {
    await Promise.all(tiktokRecreationModes.map((mode) => runners[mode]?.stop()));
    return workspace();
  });
}
