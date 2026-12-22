import type { Page } from "playwright";

/** Invoke the site's own signed read client, without exporting cookies or signing headers. */
export async function requestPinduoduoPageApi(page: Page, endpoint: string, body: Record<string, unknown>) {
  if (!["/api/cafe/anchor/list_signed_anchors", "/api/cafe/login/user_info", "/api/cafe/agency/base_info", "/mms/backbone/mcn/video/query", "/mms/backbone/mcn/video/detail", "/mms/gaia/topic/list", "/mms/gaia/topic/query/detail"].includes(endpoint)) throw new Error("不支持的采集接口");
  return page.evaluate(async ({ endpoint, body }) => {
    type Post = (url: string, body: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<unknown>;
    type Require = ((id: string) => Record<string, unknown>) & { m: Record<string, unknown> };
    const site = window as unknown as { webpackChunkmcn?: { push: (chunk: unknown) => unknown } };
    let require: Require | undefined;
    site.webpackChunkmcn?.push([[`dramabridge-read-${Date.now()}`], {}, (value: Require) => { require = value; }]);
    let post: Post | undefined;
    if (require?.m) {
      // Identify the request module by its behavior, not a build-specific module number.
      for (const [id, factory] of Object.entries(require.m)) {
        if (!String(factory).includes("fetch-plugin-webfp")) continue;
        const exports = require(id);
        post = Object.values(exports).find(value => typeof value === "function" && /["']POST["']/.test(String(value))) as Post | undefined;
        if (post) break;
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      if (post) {
        try {
          return { status: 200, native: true, body: { success: true, result: await post(endpoint, body, { signal: controller.signal }) } as unknown };
        } catch (error) {
          const failure = error as { errorCode?: number; errorMsg?: string };
          return { status: 200, native: true, body: { success: false, errorCode: failure?.errorCode, errorMsg: failure?.errorMsg ?? "平台请求失败" } as unknown };
        }
      }
      const response = await fetch(endpoint, { method: "POST", credentials: "include", signal: controller.signal,
        headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, native: false, body: await response.json() as unknown };
    } finally { clearTimeout(timer); }
  }, { endpoint, body });
}
