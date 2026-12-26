import { createHash } from "node:crypto";
import { z } from "zod";
import type { APIRequestContext, BrowserContext } from "playwright";
import { TAOBAO_DRAMA_HOME_URL } from "../shared/constants.js";

const mtopOrigin = "https://h5api.m.taobao.com";
const collectionListApi = "mtop.taobao.gcm.collection.list.query";
const collectionListVersion = "1.0";
const defaultAppKey = "12574478";
const tokenCookieName = "_m_h5_tk";

const mtopResponseSchema = z.object({
  api: z.string().optional(),
  data: z.unknown().optional(),
  ret: z.array(z.string()).optional(),
}).passthrough();

const collectionListModelSchema = z.object({
  data: z.array(z.object({
    collectionInfo: z.object({
      collectionId: z.union([z.string(), z.number()]),
      contentCount: z.coerce.number().int().nonnegative(),
    }).passthrough(),
  }).passthrough()),
  pageCount: z.coerce.number().int().nonnegative(),
  pageIndex: z.coerce.number().int().positive(),
  totalCount: z.coerce.number().int().nonnegative(),
}).passthrough();

export type TaobaoCollectionListItem = z.infer<typeof collectionListModelSchema>["data"][number];
export type TaobaoCollectionListPage = z.infer<typeof collectionListModelSchema>;

export type TaobaoCollectionListQuery = {
  pageNo?: number;
  pageSize?: number;
  keyword?: string;
  auditStatus?: number | null;
  typeList?: number[];
};

type MtopRequestInput = {
  api: string;
  version: string;
  data: Record<string, unknown>;
  token: string;
  timestamp: number;
  appKey?: string;
  callback?: string;
};

function parseJsonp(value: string) {
  const start = value.indexOf("{");
  const end = value.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("TAOBAO_MTOP_RESPONSE_INVALID");
  return mtopResponseSchema.parse(JSON.parse(value.slice(start, end + 1)));
}

function tokenFromCookieValue(value: string) {
  return value.split("_", 1)[0]?.trim() ?? "";
}

export function createTaobaoMtopRequest(input: MtopRequestInput) {
  const appKey = input.appKey ?? defaultAppKey;
  const data = JSON.stringify(input.data);
  const timestamp = String(input.timestamp);
  const sign = createHash("md5")
    .update(`${input.token}&${timestamp}&${appKey}&${data}`, "utf8")
    .digest("hex");
  const query = new URLSearchParams({
    jsv: "2.6.1",
    appKey,
    t: timestamp,
    sign,
    api: input.api,
    v: input.version,
    dataType: "originaljsonp",
    syncCookieMode: "true",
    preventFallback: "true",
    type: "originaljsonp",
    callback: input.callback ?? "mtopjsonp1",
    data,
  });
  return {
    data,
    sign,
    url: `${mtopOrigin}/h5/${input.api.toLowerCase()}/${input.version.toLowerCase()}/?${query}`,
  };
}

function isSuccessfulMtopResponse(payload: z.infer<typeof mtopResponseSchema>) {
  return payload.ret?.some((item) => item.startsWith("SUCCESS")) === true;
}

function isTokenFailure(payload: z.infer<typeof mtopResponseSchema>) {
  return payload.ret?.some((item) => /TOKEN|SESSION|ILLEGAL_ACCESS/i.test(item)) === true;
}

function isRetryableMtopFailure(payload: z.infer<typeof mtopResponseSchema>) {
  return payload.ret?.some((item) => /HSF_ASYNC_TIMEOUT|NETWORK|SYSTEM/i.test(item)) === true;
}

function wait(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

type CollectionContext = BrowserContext | APIRequestContext;

async function readMtopToken(context: CollectionContext) {
  const cookies = "cookies" in context ? await context.cookies(mtopOrigin)
    : (await context.storageState()).cookies.filter(cookie => {
      const domain = cookie.domain.replace(/^\./, "");
      return domain === "m.taobao.com" || domain === "taobao.com" || domain === "h5api.m.taobao.com";
    });
  const token = tokenFromCookieValue(
    cookies.find((cookie) => cookie.name === tokenCookieName)?.value ?? "",
  );
  if (!token) throw new Error("TAOBAO_MTOP_LOGIN_TOKEN_REQUIRED");
  return token;
}

type CollectionRead = { api: string; version: string; data: Record<string, unknown> };
const pendingSessionChecks = new WeakMap<BrowserContext, CollectionRead>();

export async function verifyTaobaoCollectionSession(context: BrowserContext) {
  const check = pendingSessionChecks.get(context);
  if (!check) throw new Error("缺少待复核的淘宝合集查询");
  await queryWithCreatorSdk(context, check.api, check.version, check.data);
  pendingSessionChecks.delete(context);
}

// Recover read-only collection queries on a fresh creator page in the same account
// context. The task tab can contain a partially filled form or an upload queue.
async function queryWithCreatorSdk(context: BrowserContext, api: string, version: string, data: Record<string, unknown>) {
  const page = await context.newPage();
  try {
    await page.goto(TAOBAO_DRAMA_HOME_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const sdkReady = await page.waitForFunction(() => {
      if (!["creator.guanghe.taobao.com", "creator.tiancheng.taobao.com"].includes(location.hostname)) return "redirect";
      return typeof (window as Window & { lib?: { mtop?: { request?: unknown } } }).lib?.mtop?.request === "function";
    }, undefined, { timeout: 20_000 });
    if (await sdkReady.jsonValue() === "redirect") throw new Error("淘宝合集页跳转到登录或验证页面");
    const payload = mtopResponseSchema.parse(await page.evaluate(async ({ api, version, data }) => {
      const sdk = (window as Window & { lib?: { mtop?: { request: (options: Record<string, unknown>) => Promise<unknown> } } }).lib?.mtop;
      if (!sdk) throw new Error("合集页客户端尚未就绪");
      try {
        return await sdk.request({ api, v: version, data, dataType: "originaljsonp", syncCookieMode: true, timeout: 30000 });
      } catch (error) {
        // The SDK rejects with an MTOP response object for business errors.
        if (error && typeof error === "object" && "ret" in error) return { ret: error.ret };
        throw new Error("淘宝页面客户端查询失败");
      }
    }, { api, version, data }));
    if (isSuccessfulMtopResponse(payload)) return payload.data;
    throw new Error(`TAOBAO_MTOP_REQUEST_REJECTED: ${JSON.stringify(payload.ret ?? [])}`);
  } finally {
    await page.close().catch(() => undefined);
  }
}

export async function requestTaobaoMtop(
  context: CollectionContext,
  api: string,
  version: string,
  data: Record<string, unknown>,
) {
  let lastPayload: z.infer<typeof mtopResponseSchema> | undefined;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    let token: string;
    try {
      token = await readMtopToken(context);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "TAOBAO_MTOP_LOGIN_TOKEN_REQUIRED") throw error;
      return recoverCollectionQuery(error.message);
    }
    const request = createTaobaoMtopRequest({
      api,
      version,
      data,
      token,
      timestamp: Date.now(),
      callback: `mtopjsonp${attempt}`,
    });
    const client = "cookies" in context ? context.request : context;
    const response = await client.get(request.url, {
      headers: {
        accept: "*/*",
        referer: "https://creator.guanghe.taobao.com/",
      },
      timeout: 30_000, maxRedirects: 0,
    }).catch(() => { throw new Error("淘宝接口请求失败，请检查网络"); });
    let payload;
    try {
      if (!response.ok()) throw new Error(`TAOBAO_MTOP_REQUEST_FAILED: status=${response.status()}`);
      payload = parseJsonp(await response.text());
    } finally {
      await response.dispose?.();
    }
    if (isSuccessfulMtopResponse(payload)) return payload.data;
    if (!("cookies" in context) && isTokenFailure(payload) && attempt === 1
      && payload.ret?.some(item => /FAIL_SYS_TOKEN_(EXOIRED|EXPIRED|EMPTY)/.test(item))) continue;
    if (isTokenFailure(payload)) return recoverCollectionQuery((payload.ret ?? []).join("；"));
    lastPayload = payload;
    if (api.endsWith(".download.task.create")) break;
    if (!isRetryableMtopFailure(payload) || attempt === 5) break;
    await wait(attempt * 1_000);
  }
  throw new Error(`TAOBAO_MTOP_REQUEST_REJECTED: ${JSON.stringify(lastPayload?.ret ?? [])}`);

  async function recoverCollectionQuery(original: string) {
    if (!("cookies" in context)) throw new Error("淘宝登录状态失效，请重新登录采集账号");
    // No automatic replay of writes through this exported request helper.
    if (![collectionListApi, "mtop.taobao.gcm.collection.detail"].includes(api))
      throw new Error(`TAOBAO_MTOP_REQUEST_REJECTED: ${original}`);
    try {
      return await queryWithCreatorSdk(context, api, version, data);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("TAOBAO_MTOP_REQUEST_REJECTED:")
        && !/SESSION|TOKEN|ILLEGAL_ACCESS/i.test(error.message)) throw error;
      pendingSessionChecks.set(context, { api, version, data });
      throw new Error(`TAOBAO_COLLECTION_SESSION_RECOVERY_FAILED: ${original}；页面复核：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

}

export async function queryTaobaoCollectionList(
  context: CollectionContext,
  query: TaobaoCollectionListQuery = {},
): Promise<TaobaoCollectionListPage> {
  const pageNo = query.pageNo ?? 1;
  const pageSize = query.pageSize ?? 10;
  if (!Number.isInteger(pageNo) || pageNo < 1) throw new Error("TAOBAO_COLLECTION_PAGE_NO_INVALID");
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 10) {
    throw new Error("TAOBAO_COLLECTION_PAGE_SIZE_INVALID");
  }
  const data = await requestTaobaoMtop(context, collectionListApi, collectionListVersion, {
    bizCondition: JSON.stringify({
      typeList: query.typeList ?? [1, 3],
      keyword: query.keyword?.trim() ?? "",
      auditStatus: query.auditStatus ?? null,
    }),
    agentId: "",
    mode: 0,
    agentType: "matrix",
    source: "guanghe",
    pageNo,
    pageSize,
  });
  const model = z.object({ model: collectionListModelSchema }).passthrough().parse(data).model;
  if (model.pageIndex !== pageNo) {
    throw new Error(`TAOBAO_COLLECTION_PAGE_MISMATCH: expected=${pageNo} actual=${model.pageIndex}`);
  }
  return model;
}

export async function queryAllTaobaoCollections(
  context: CollectionContext,
  query: Omit<TaobaoCollectionListQuery, "pageNo"> = {},
  progress?: (label: string) => void,
) {
  progress?.("读取合集第 1 页");
  const firstPage = await queryTaobaoCollectionList(context, { ...query, pageNo: 1 });
  const pages = [firstPage];
  for (let pageNo = 2; pageNo <= firstPage.pageCount; pageNo += 1) {
    progress?.(`合集 ${pageNo}/${firstPage.pageCount}`);
    await wait(500);
    const page = await queryTaobaoCollectionList(context, { ...query, pageNo });
    if (page.pageCount !== firstPage.pageCount || page.totalCount !== firstPage.totalCount) {
      throw new Error("淘宝合集总数发生变化，请重新采集");
    }
    pages.push(page);
  }
  const data = pages.flatMap((page) => page.data);
  const uniqueIds = new Set(data.map((item) => String(item.collectionInfo.collectionId)));
  if (data.length !== firstPage.totalCount || uniqueIds.size !== firstPage.totalCount) {
    throw new Error(
      `TAOBAO_COLLECTION_TOTAL_MISMATCH: expected=${firstPage.totalCount} `
      + `actual=${data.length} unique=${uniqueIds.size}`,
    );
  }
  return {
    data,
    pageCount: firstPage.pageCount,
    totalCount: firstPage.totalCount,
  };
}
