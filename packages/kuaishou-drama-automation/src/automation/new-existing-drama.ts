import type { Page } from "playwright";
import type { KuaishouDramaPublishVariant, KuaishouDramaRuntimeOptions } from "../shared/types.js";
import { log } from "./browser-session.js";

export type KuaishouDramaQuerySaleType = 0 | 3;
type RecordValue = Record<string, unknown>;
type QueryResponse = {
  result?: unknown;
  successful?: unknown;
  error_msg?: unknown;
  data?: { data?: unknown; totalCount?: unknown };
};

export function kuaishouQuerySaleType(variant: KuaishouDramaPublishVariant): KuaishouDramaQuerySaleType {
  return variant.kind === "full-paid" ? 0 : 3;
}

/** Preserve the runtime's legacy return shape; all request/response fields below are new-site fields. */
export function findExistingKuaishouDrama(response: unknown, title: string, saleType: KuaishouDramaQuerySaleType) {
  const parsed = response as QueryResponse | null;
  if (parsed?.successful !== true || parsed.result !== 1) {
    throw new Error(`KUAISHOU_DRAMA_EXISTING_QUERY_FAILED: ${String(parsed?.error_msg ?? "invalid response")}`);
  }
  if (!Array.isArray(parsed.data?.data)) throw new Error("KUAISHOU_DRAMA_EXISTING_QUERY_DATA_MISSING");
  const normalizedTitle = title.trim();
  const revenueType = saleType === 0 ? 1 : 2;
  const matches = (parsed.data.data as RecordValue[]).filter(item => {
    if (typeof item?.seriesName !== "string" || item.seriesName.trim() !== normalizedTitle) return false;
    if (item.contentType !== undefined && item.contentType !== 2) return false;
    if (!Number.isInteger(item.seriesId) || Number(item.seriesId) <= 0) {
      throw new Error("KUAISHOU_DRAMA_EXISTING_SERIES_ID_INVALID");
    }
    if (![1, 2, 3, 4, 5].includes(Number(item.seriesAuditStatus))) {
      throw new Error(`KUAISHOU_DRAMA_EXISTING_STATUS_UNKNOWN: title=${normalizedTitle}; status=${String(item.seriesAuditStatus)}`);
    }
    // Before sale configuration a draft has no monetization mode yet; reuse it instead of creating a duplicate.
    if (item.seriesAuditStatus === 1 && item.seriesRevenueList == null) return true;
    if (!Array.isArray(item.seriesRevenueList) || !item.seriesRevenueList.length) {
      const revenue = item.seriesRevenueList;
      const shape = Array.isArray(revenue) ? "[]" : revenue == null ? String(revenue) : typeof revenue;
      throw new Error(
        `KUAISHOU_DRAMA_EXISTING_REVENUE_UNKNOWN: title=${normalizedTitle}; seriesId=${item.seriesId}; ` +
        `seriesAuditStatus=${item.seriesAuditStatus}; seriesRevenueList=${shape}; expectedCode=${revenueType}`,
      );
    }
    return item.seriesRevenueList.some((entry: unknown) => (entry as RecordValue)?.code === revenueType);
  });
  const submitted = matches.filter(item => [2, 3, 4].includes(Number(item.seriesAuditStatus)));
  const candidates = submitted.length ? submitted : matches;
  if (candidates.length > 1) throw new Error(`KUAISHOU_DRAMA_EXISTING_QUERY_AMBIGUOUS: title=${normalizedTitle}; count=${candidates.length}`);
  const item = candidates[0];
  if (!item) return null;
  const auditStatus = Number(item.seriesAuditStatus);
  const state: "draft" | "rejected" | "submitted" = auditStatus === 1 ? "draft" : auditStatus === 5 ? "rejected" : "submitted";
  return {
    miniSeriesId: Number(item.seriesId), title: normalizedTitle, saleType, auditStatus, state,
    rejectionReason: state === "rejected" ? "审核未通过，请在新版快手平台查看审核原因" : undefined,
  };
}

export async function queryExistingKuaishouDrama(page: Page, variant: KuaishouDramaPublishVariant, options: KuaishouDramaRuntimeOptions, _allSaleTypes = false) {
  const saleType = kuaishouQuerySaleType(variant);
  const response = await page.evaluate(async ({ title }) => {
    const request = async (endpoint: string, body: unknown) => {
      const result = await fetch(endpoint, {
        method: "POST", credentials: "include", signal: AbortSignal.timeout(30_000),
        headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      if (!result.ok) throw new Error(`快手已有短剧查询失败 HTTP ${result.status}`);
      const parsed = await result.json();
      if (parsed?.successful !== true || parsed.result !== 1) throw new Error(`快手已有短剧查询失败: ${String(parsed?.error_msg ?? "unknown")}`);
      return parsed;
    };
    // The new title select is a paginated suggestion API; list accepts series IDs, not a title string.
    const ids = new Set<number>();
    const seenCursors = new Set<string>();
    let cursor = "";
    for (let round = 0; round < 100; round += 1) {
      if (seenCursors.has(cursor)) throw new Error("KUAISHOU_DRAMA_EXISTING_SUGGEST_CURSOR_REPEATED");
      seenCursors.add(cursor);
      const suggestions = await request("/rest/ad/native/series/content/query/suggest", { keyword: title, cursor });
      if (!Array.isArray(suggestions.data?.items)) throw new Error("KUAISHOU_DRAMA_EXISTING_SUGGEST_DATA_MISSING");
      for (const item of suggestions.data.items) {
        if (typeof item?.name === "string" && item.name.trim() === title.trim()) {
          const id = Number(item.id);
          if (!Number.isSafeInteger(id) || id <= 0) throw new Error("KUAISHOU_DRAMA_EXISTING_SERIES_ID_INVALID");
          ids.add(id);
        }
      }
      const next = suggestions.data.nextCursor;
      if (next === "-1" || next === -1) break;
      if (typeof next !== "string" && typeof next !== "number") throw new Error("KUAISHOU_DRAMA_EXISTING_SUGGEST_CURSOR_MISSING");
      cursor = String(next);
      if (round === 99) throw new Error("KUAISHOU_DRAMA_EXISTING_SUGGEST_PAGINATION_LIMIT");
    }
    if (!ids.size) return { result: 1, successful: true, data: { data: [], totalCount: 0 } };
    const items: unknown[] = [];
    for (let pageIndex = 1; pageIndex <= 100; pageIndex += 1) {
      const parsed = await request("/rest/ad/native/series/content/query/list", {
        seriesIdList: [...ids], pageQueryParam: { pageIndex, pageSize: 50 },
      });
      if (!Array.isArray(parsed.data?.data)) throw new Error("KUAISHOU_DRAMA_EXISTING_QUERY_DATA_MISSING");
      items.push(...parsed.data.data);
      if ((typeof parsed.data.totalCount === "number" && items.length >= parsed.data.totalCount) || parsed.data.data.length < 50) {
        return { ...parsed, data: { ...parsed.data, data: items } };
      }
    }
    throw new Error("KUAISHOU_DRAMA_EXISTING_QUERY_PAGINATION_LIMIT");
  }, { title: variant.title });
  const existing = findExistingKuaishouDrama(response, variant.title, saleType);
  log(options, `[kuaishou-drama] new-site existing lookup: title=${variant.title}; seriesId=${existing?.miniSeriesId ?? "none"}`);
  return existing;
}

export async function openExistingKuaishouDramaVideoStep(page: Page, miniSeriesId: number, options: KuaishouDramaRuntimeOptions) {
  const url = new URL("https://kdj.kuaishou.com/page/content/content-management/create/episode-info");
  url.searchParams.set("seriesId", String(miniSeriesId));
  log(options, `[kuaishou-drama] opening new-site episode form: seriesId=${miniSeriesId}`);
  await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.getByRole("button", { name: /上传新剧集/ }).waitFor({ state: "visible", timeout: 60_000 });
}

/** New-site tw() rehydrates videoInfo only from videoPreviewUrl; this verifies upload presence, not audit approval. */
export function missingKuaishouEpisodes(detail: unknown, expected: number): number[] {
  const response = detail as { result?: unknown; successful?: unknown; data?: { episodeInfoList?: unknown } } | null;
  if (!Number.isSafeInteger(expected) || expected <= 0) throw new Error("快手任务集数无效");
  if (response?.successful !== true || response.result !== 1 || !Array.isArray(response.data?.episodeInfoList)) {
    throw new Error("快手未返回新版分集上传明细，无法确认剧集齐全");
  }
  const seen = new Set<number>();
  const ready = new Set<number>();
  for (const item of response.data.episodeInfoList as RecordValue[]) {
    const number = item?.episodeSeqNo;
    if (!Number.isInteger(number) || Number(number) < 1 || Number(number) > expected || seen.has(Number(number))) {
      throw new Error(`平台分集编号重复或与任务的 ${expected} 集不符，请核对版本`);
    }
    seen.add(Number(number));
    if (typeof item.videoPreviewUrl === "string" && /^https?:\/\//.test(item.videoPreviewUrl)
      && Number.isSafeInteger(item.videoResourceId) && Number(item.videoResourceId) > 0) ready.add(Number(number));
  }
  return Array.from({ length: expected }, (_, index) => index + 1).filter(number => !ready.has(number));
}

export async function readMissingKuaishouEpisodes(page: Page, miniSeriesId: number, expected: number) {
  const detail = await page.evaluate(async seriesId => {
    const response = await fetch("/rest/ad/native/series/content/manage/info/episodeInfo", {
      method: "POST", credentials: "include", signal: AbortSignal.timeout(30_000),
      headers: { "content-type": "application/json" }, body: JSON.stringify({ seriesId }),
    });
    if (!response.ok) throw new Error(`快手分集明细查询失败 HTTP ${response.status}`);
    return response.json();
  }, miniSeriesId);
  return missingKuaishouEpisodes(detail, expected);
}
