import type { Page } from "playwright";
import { BAIDU_DRAMA_CONTENT_URL } from "../shared/constants.js";

export class BaiduDramaAlreadyExistsError extends Error {
  constructor(title: string) {
    super(`BAIDU_DRAMA_ALREADY_EXISTS: 当前百度账号已存在同名短剧《${title}》，未执行重复创建`);
  }
}

// Runs in the account's own content tab. Never transfer cookies, tokens or
// full article records to the desktop process.
async function searchPlaylets({ title, contentUrl }: { title: string; contentUrl: string }) {
  if (location.origin + location.pathname !== contentUrl) return { error: "未进入百度短剧内容管理页" };
  const url = new URL("/pcui/article/lists", location.origin);
  url.search = new URLSearchParams({
    type: "video_set", platform_type: "playlet", is_playlet: "1",
    pageSize: "50", search: title, collection: "",
  }).toString();
  let expectedTotal: number | undefined;
  let received = 0;
  const deadline = Date.now() + 120_000;
  for (let currentPage = 1; ; currentPage++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { error: "查询超时" };
    url.searchParams.set("currentPage", String(currentPage));
    const response = await fetch(url, {
      credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { Accept: "application/json, text/plain, */*" },
      signal: AbortSignal.timeout(Math.min(remaining, 30_000)),
    });
    if (!response.ok) return { error: `内容管理接口返回 HTTP ${response.status}` };
    const result = await response.json();
    if (result?.errno !== 0 && result?.errno !== "0") {
      return { error: Number.isInteger(result?.errno) ? `百度查询失败（errno=${result.errno}）` : "百度未返回有效的查询状态" };
    }
    const { list, page } = result.data ?? {};
    if (!Array.isArray(list) || page?.currentPage !== currentPage) return { error: "搜索列表或页码异常" };
    let missingTitle = false;
    for (const item of list) {
      if (typeof item?.title !== "string" || !item.title.trim()) missingTitle = true;
      else if (item.title.trim() === title) return { found: true };
    }
    if (missingTitle) return { error: "搜索结果缺少剧名" };
    // Baidu search is fuzzy, even with a complete title. A negative result
    // is reliable only after all pages have been read without gaps.
    const { totalCount, totalPage, pageSize } = page;
    if (!Number.isSafeInteger(totalCount) || totalCount < 0 || !Number.isSafeInteger(pageSize) || pageSize < 1
      || totalPage !== Math.ceil(totalCount / pageSize)
      || (expectedTotal !== undefined && totalCount !== expectedTotal)
      || received !== (currentPage - 1) * pageSize
      || list.length !== Math.min(pageSize, totalCount - received)) {
      return { error: "搜索结果分页不完整或查询期间发生变化" };
    }
    received += list.length;
    if (received === totalCount) return { found: false };
    expectedTotal = totalCount;
  }
}

export async function checkBaiduDramaTitle(page: Page, publishTitle: string) {
  const title = publishTitle.trim();
  if (!title) throw new Error("BAIDU_DRAMA_LOOKUP_FAILED: 缺少要查重的百度发布剧名");
  let result: Awaited<ReturnType<typeof searchPlaylets>>;
  try {
    await page.goto(BAIDU_DRAMA_CONTENT_URL, { waitUntil: "commit", timeout: 30_000 });
    result = await page.evaluate(searchPlaylets, { title, contentUrl: BAIDU_DRAMA_CONTENT_URL });
  } catch {
    // Browser/network exceptions may include login URLs or response bodies.
    result = { error: "内容管理页或查询接口访问异常" };
  }
  if (result.found === true) throw new BaiduDramaAlreadyExistsError(title);
  if (result.found !== false) {
    throw new Error(`BAIDU_DRAMA_LOOKUP_FAILED: 《${title}》查重未完成，${result.error}。已停止创建，请检查百度登录状态或网络后重试`);
  }
}
