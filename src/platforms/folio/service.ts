export const folioService = {
  async openWorkspace(): Promise<void> {
    if (!window.ipcRenderer) throw new Error("Folio 协作空间仅在桌面应用内可用");
    await window.ipcRenderer.invoke("folio:workspace:open");
  },
};
