import { createFeishuTaskService } from "../feishu/task-service";
export type { FeishuRunnerState as RecreationMonitor } from "../feishu/task-types";
export const tiktokNetdiskService = {
  ...createFeishuTaskService("tiktok-drama:netdisk"),
  async openTable() {
    if (!window.ipcRenderer) throw new Error("请在桌面应用内打开 Folio 表格");
    await window.ipcRenderer.invoke("tiktok-drama:netdisk:open-table");
  },
};
