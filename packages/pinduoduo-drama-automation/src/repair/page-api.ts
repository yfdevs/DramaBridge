import type { Page } from "playwright";
import { setTimeout as delay } from "node:timers/promises";

/** Invoke the site's own signed read client, without exporting cookies or signing headers. */
export async function requestPinduoduoPageApi(page: Page, endpoint: string, body: Record<string, unknown>) {
  const initialUrl = page.url?.();
  for (let attempt = 0; ; attempt++) {
    const response = await requestOnce(page, endpoint, body);
    const data = response.body as { success?: unknown; errorCode?: unknown; error_code?: unknown } | null;
    const transient = data?.success === false && String(data.error_code ?? data.errorCode) === "40002";
    if (!transient || attempt >= 2 || page.isClosed?.() || (initialUrl && page.url() !== initialUrl)) return response;
    // These are strictly read endpoints. Never refresh the page or replay a
    // publication/edit just because a native query returned a temporary error.
    await delay(500 * 2 ** attempt);
    if (page.isClosed?.() || (initialUrl && page.url() !== initialUrl)) return response;
  }
}

async function requestOnce(page: Page, endpoint: string, body: Record<string, unknown>) {
  if (!["/api/cafe/anchor/list_signed_anchors", "/api/cafe/login/user_info", "/api/cafe/agency/base_info", "/mms/backbone/mcn/video/query", "/mms/backbone/mcn/video/detail", "/mms/gaia/topic/list", "/mms/gaia/topic/query/detail", "/mms/gaia/topic/user_feed_list"].includes(endpoint)) throw new Error("不支持的采集接口");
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
          const failure = error as { errorCode?: number | string; error_code?: number | string; errorMsg?: string; error_msg?: string };
          return { status: 200, native: true, body: { success: false, errorCode: failure?.errorCode ?? failure?.error_code, errorMsg: failure?.errorMsg ?? failure?.error_msg ?? "平台请求失败" } as unknown };
        }
      }
      const response = await fetch(endpoint, { method: "POST", credentials: "include", signal: controller.signal,
        headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, native: false, body: await response.json() as unknown };
    } finally { clearTimeout(timer); }
  }, { endpoint, body });
}
