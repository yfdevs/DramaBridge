import { safeStorage } from "electron";
import { FeishuClient, FeishuTables } from "@dramabridge/feishu";
import { createValidatedStore } from "../../core/config-store";
import { trpcIpc as ipcMain } from "../../ipc";
import type { FeishuSettings, FeishuSettingsInput } from "../../../src/platforms/feishu/service";

let store: ReturnType<typeof createStore> | undefined;
const createStore = () =>
  createValidatedStore({
    name: "feishu-tables",
    defaults: {
      appId: "",
      secretCiphertext: "",
      tableUrl: "",
    },
  });
const configStore = () => (store ??= createStore());
const users = new Set<string>();
export function lockFeishuSettings(owner: string, locked: boolean) {
  if (locked) users.add(owner);
  else users.delete(owner);
}
export function readFeishuSettings(): FeishuSettings {
  const value = configStore().store;
  return { appId: value.appId, hasSecret: !!value.secretCiphertext, tableUrl: value.tableUrl };
}
function configuredFeishuClient() {
  const stored = configStore().store;
  if (!stored.appId || !stored.secretCiphertext)
    throw new Error("请先在全局配置 → 飞书表格中保存 App ID 和 App Secret");
  if (!safeStorage.isEncryptionAvailable()) throw new Error("系统安全存储不可用，无法读取飞书凭证");
  const appSecret = safeStorage.decryptString(Buffer.from(stored.secretCiphertext, "base64"));
  return new FeishuClient({ appId: stored.appId, appSecret });
}
export function configuredFeishuTables() {
  return new FeishuTables(configuredFeishuClient());
}
export function registerFeishuTableHandlers() {
  ipcMain.handle("feishu:tables:settings", readFeishuSettings);
  ipcMain.handle("feishu:tables:save", (_event, input: FeishuSettingsInput) => {
    if (users.size) throw new Error("请先停止各平台的表格任务，再修改飞书连接");
    if (!input || typeof input.appId !== "string" || !/^cli_[a-zA-Z0-9]+$/.test(input.appId.trim()))
      throw new Error("App ID 无效");
    const settings = configStore();
    let secretCiphertext = settings.get("secretCiphertext");
    if (typeof input.appSecret === "string" && input.appSecret.trim()) {
      if (!safeStorage.isEncryptionAvailable())
        throw new Error("系统安全存储不可用，无法保存飞书凭证");
      secretCiphertext = safeStorage.encryptString(input.appSecret.trim()).toString("base64");
    } else if (!secretCiphertext || input.appId.trim() !== settings.get("appId"))
      throw new Error("更换应用时请同时填写新的 App Secret");
    settings.store = { ...settings.store, appId: input.appId.trim(), secretCiphertext };
    return readFeishuSettings();
  });
  ipcMain.handle("feishu:tables:test", async () => {
    await configuredFeishuClient().verifyCredentials();
    return { verified: true };
  });
}
