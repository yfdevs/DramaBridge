import { dialog } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { trpcIpc } from "../../ipc";
import type { RpaBackend } from "./rpa-backend";

export function registerRpaTaskFiles(channel: string, backend: () => RpaBackend, prefix: string, platform?: string) {
  trpcIpc.handle(`${channel}:template`, async () => {
    const output = await dialog.showSaveDialog({ defaultPath: `${platform || "pinduoduo-drama"}-任务模板.xlsx`, filters: [{ name: "Excel", extensions: ["xlsx"] }] });
    if (output.canceled || !output.filePath) return;
    const bytes = await backend().request<Uint8Array>(`${prefix}/template${platform ? `?platform=${platform}` : ""}`, undefined, "GET", true);
    await writeFile(output.filePath, bytes);
    return output.filePath;
  });
  trpcIpc.handle(`${channel}:import-excel`, async () => {
    const input = await dialog.showOpenDialog({ properties: ["openFile"], filters: [{ name: "Excel", extensions: ["xlsx"] }] });
    if (input.canceled || !input.filePaths[0]) return;
    const file = input.filePaths[0];
    const data = new FormData();
    data.append("file", new Blob([new Uint8Array(await readFile(file))]), path.basename(file));
    if (platform) data.append("platform", platform);
    return backend().request(`${prefix}/importExcel`, data);
  });
}
