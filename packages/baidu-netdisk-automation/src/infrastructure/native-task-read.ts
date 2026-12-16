import { ensureBaiduCdpPort, getTargets } from "./cdp.js";
import { readNativePage } from "./native-downloader.js";
import { decodeNativeDownloadHistory } from "./native-download-history.js";
import { decodeNativeDownloadTasks, selectNativeDownloadStatus, type NativeTask } from "./native-download-status.js";
import { runNativeTaskOperationExclusive } from "./native-task-lane.js";
import { baiduNativeTaskSnapshotExpression, isMissingBaiduRemoteObject } from "./native-task-snapshot.js";
import { sleep } from "./utils.js";

type ListKind = "tasks" | "history";
type Snapshot = { errorNo?: unknown; count?: unknown; items?: unknown; json?: unknown; active?: boolean };
const polling = new Map<string, Promise<NativeTask[]>>();

function readList(port: number, kind: ListKind) {
  return runNativeTaskOperationExclusive(port, async () => {
    const read = async () => readNativePage(port, await getTargets(port), async page => {
      const payload = await page.evaluate<Snapshot>(
        baiduNativeTaskSnapshotExpression(kind), 5_000, "读取网盘下载记录",
      );
      if (kind === "history") return decodeNativeDownloadHistory(payload);
      const list = decodeNativeDownloadTasks(payload);
      if (Number(payload.count) > list.length) throw new Error("客户端下载任务列表未完整返回，不能确认任务缺失");
      return list;
    });
    try {
      return await read();
    } catch (error) {
      if (!isMissingBaiduRemoteObject(error)) throw error;
      await sleep(100);
      return read();
    }
  });
}

// One native callback returns the whole client list. Concurrent monitors can
// share that read, but a pre-submit check must always see a fresh snapshot.
function pollList(port: number, kind: ListKind) {
  const key = port + ":" + kind;
  const pending = polling.get(key);
  if (pending) return pending;
  const current = ensureBaiduCdpPort(port)
    .then(() => readList(port, kind))
    .finally(() => polling.delete(key));
  polling.set(key, current);
  return current;
}

export async function getNativeDownloadTask(
  port: number,
  targetName: string,
  expectedServerPath = "",
  expectedDownloadRoot = "",
  targetNames?: string[],
  includeHistory = false,
) {
  const options = { targetName, expectedServerPath, expectedDownloadRoot, targetNames };
  const tasks = await (includeHistory ? pollList(port, "tasks") : readList(port, "tasks"));
  const result = selectNativeDownloadStatus(tasks, options);
  if (result.matched || !includeHistory) return {...result, historyOnly: false};
  const historical = selectNativeDownloadStatus(await pollList(port, "history"), options);
  // History survives both a client restart and deletion of the downloaded files.
  // Keep the candidate path for disk validation, never use it as a live task.
  return historical.matched ? {...historical, historyOnly: true} : {...result, historyOnly: false};
}
