import { createFeishuTaskService } from "../feishu/task-service";
import type { TiktokRecreationMode, TiktokRecreationWorkspace } from "./recreation-types";
export type { FeishuRunnerState as RecreationMonitor } from "../feishu/task-types";
function invoke(action: string, ...args: unknown[]): Promise<TiktokRecreationWorkspace> {
  if (!window.ipcRenderer) return Promise.reject(new Error("二创任务仅在桌面应用内可用"));
  return window.ipcRenderer.invoke(
    `tiktok-drama:netdisk:${action}`,
    ...args,
  ) as Promise<TiktokRecreationWorkspace>;
}
export const tiktokNetdiskService = {
  ...createFeishuTaskService("tiktok-drama:netdisk"),
  workspace: () => invoke("workspace"),
  start: (modes: TiktokRecreationMode[] = ["100"]) => invoke("start", modes),
  pause: () => invoke("pause"),
  async openTable(mode: TiktokRecreationMode = "100") {
    if (!window.ipcRenderer) throw new Error("请在桌面应用内打开 Folio 表格");
    await window.ipcRenderer.invoke("tiktok-drama:netdisk:open-table", mode);
  },
};
