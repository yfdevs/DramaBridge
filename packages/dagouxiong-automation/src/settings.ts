import type { Page } from "playwright";

const ark = "https://ark.cn-beijing.volces.com/api/v3";
type Settings = { apiKey?: string; apiBase?: string };
type Desktop = {
  getSettings(): Promise<Settings>;
  saveSettings(value: Settings): Promise<Settings>;
};

// Run inside the local desktop workbench. Existing settings never leave the page.
async function configure({ base, key }: { base: string; key?: string }) {
  if (location.protocol !== "http:" || location.hostname !== "127.0.0.1" || location.pathname !== "/workbench")
    return "unexpected";
  const desktop = (window as Window & { liumeitiDesktop?: Desktop }).liumeitiDesktop;
  if (!desktop?.getSettings) return "unsupported";
  const settings = await desktop.getSettings();
  if (settings.apiKey?.trim()) return "ready";
  if (settings.apiBase && settings.apiBase.trim().replace(/\/+$/, "") !== base) return "custom";
  if (!desktop.saveSettings) return "unsupported";
  if (!key) return "missing";
  await desktop.saveSettings({ ...settings, apiBase: base, apiKey: key });
  const saved = await desktop.getSettings();
  return saved.apiKey === key && saved.apiBase === base ? "ready" : "failed";
}

export async function ensureStudioKey(page: Page, getArkKey: () => string) {
  const check = async (key?: string) => {
    try {
      return await page.evaluate(configure, { base: ark, key });
    } catch {
      // IPC and Playwright exceptions may contain the submitted payload.
      throw new Error("无法读写大狗熊的 API 设置，请在大狗熊的头像 → API 设置中手动保存密钥。");
    }
  };
  let status = await check();
  if (status === "missing") {
    const key = getArkKey().trim();
    if (!key)
      throw new Error("大狗熊未配置密钥，请先在全局配置 → AI 服务填写火山方舟 API 密钥并保存。");
    status = await check(key);
  }
  if (status === "custom")
    throw new Error("大狗熊使用了其他接口，未写入火山方舟密钥。请在大狗熊的头像 → API 设置中单独配置。");
  if (status !== "ready")
    throw new Error("无法确认大狗熊的密钥配置，请在大狗熊的头像 → API 设置中手动保存密钥。");
}
