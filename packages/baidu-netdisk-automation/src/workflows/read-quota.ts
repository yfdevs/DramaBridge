import { getTargets, withPage } from "../infrastructure/cdp.js";
import { isBaiduFileRenderer, isBaiduMainFileTarget } from "../infrastructure/main-file-target.js";

async function readQuotaInPage() {
  type QuotaResponse = { data?: { errno: number; used: number; total: number }; ajaxError?: unknown; networkError?: unknown };
  const client = globalThis as unknown as {
    require: (name: string) => { app: { $Net: (options: object) => Promise<QuotaResponse> } };
  };
  const result = await client.require("@electron/remote").app.$Net({
    method: "get", url: "https://pan.baidu.com/api/quota", params: {},
  });
  const data = result.data;
  if (result.ajaxError || result.networkError || !data || data.errno !== 0 ||
      !Number.isSafeInteger(data.used) || data.used < 0 || !Number.isSafeInteger(data.total) || data.total <= 0) {
    throw new Error("无法读取百度网盘容量");
  }
  return { used: data.used, total: data.total };
}

export async function readBaiduNetdiskQuota(port: number) {
  const targets = await getTargets(port);
  for (const candidate of targets.filter(isBaiduFileRenderer)) {
    const role = await withPage(candidate, page => page.evaluate<{ windowId?: number; mainWindowId?: number }>("(()=>{const r=globalThis.require?.('@electron/remote');return {windowId:r?.getCurrentWindow()?.id,mainWindowId:r?.app?.mainBrowserwindow?.id};})()")).catch(() => null);
    if (role && isBaiduMainFileTarget({ ...candidate, ...role })) return withPage(candidate, page => page.evaluate<{ used: number; total: number }>(`(${readQuotaInPage.toString()})()`, 10_000));
  }
  throw new Error("官方网盘文件管理窗口不可用，请先连接并登录百度网盘客户端");
}
