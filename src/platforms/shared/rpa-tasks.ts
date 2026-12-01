export type ImportResult = { total: number; successCount: number; skipCount: number; failCount: number; errors: Array<{ row: number; message: string }> };
export type BackendTask = { id: number; originalTitle: string; episodeCount: number; rpaStatus: string; errorMessage?: string;
  payloadJson?: { baiduPanResourceLink?: string }; resultJson?: { shareUrl?: string; stage?: string; completed?: number; total?: number } };
export function createRpaTasksService(channel: string) {
  const invoke = <T>(action: string, ...args: unknown[]): Promise<T> => {
    if (!window.ipcRenderer) return Promise.reject(new Error("任务管理仅在桌面应用中可用"));
    return window.ipcRenderer.invoke(`${channel}:${action}`, ...args) as Promise<T>;
  };
  return {
    template: () => invoke<string | undefined>("template"),
    importExcel: () => invoke<ImportResult | undefined>("import-excel"),
    page: (filter: { page: number; pageSize: number; rpaStatus?: string; originalTitle?: string }) => invoke<{ total: number; data: BackendTask[] }>("page", filter),
    updateStatus: (ids: number[], rpaStatus: "READY" | "PAUSED") => invoke<Array<{ id: number; success: boolean; message?: string }>>("update-status", { ids, rpaStatus, remark: "客户端任务管理" }),
  };
}
