import { setTimeout as delay } from "node:timers/promises";
import { parsePinduoduoRead, PinduoduoReadError } from "../shared/read-response.js";
import type { BrowserContext, Page, Response } from "playwright";
import { z } from "zod";
import { requestPinduoduoPageApi } from "../repair/page-api.js";
import { PINDUODUO_CREATOR_MANAGEMENT_LIST_URL, PINDUODUO_MCN_ORIGIN } from "../shared/constants.js";
import { log } from "../shared/logger.js";
import type { PinduoduoDramaRuntimeOptions } from "../shared/types.js";
import { readLoginSignals } from "@dramabridge/browser-window";
import { PinduoduoLoginRequiredError, isPinduoduoLoginRequired } from "../shared/login-required.js";

const SIGNED_CREATORS_PATH = "/api/cafe/anchor/list_signed_anchors";
const USER_INFO_PATH = "/api/cafe/login/user_info";
const creatorSchema = z.object({
  anchor_uid: z.union([z.string().regex(/^\d+$/), z.number().int().positive().safe()]),
  anchor_name: z.string().trim().min(1),
  room_id: z.string().optional(),
  upload_video: z.boolean().optional(),
  permit_operate: z.boolean().optional(),
});
const creatorListSchema = z.object({
  success: z.literal(true),
  result: z.object({
    model: z.array(creatorSchema),
    page: z.number().int().positive(),
    total: z.number().int().nonnegative(),
    page_size: z.number().int().positive(),
  }),
});

export class SignedCreatorListUnavailable extends PinduoduoReadError {}

export type PinduoduoCreatorAccount = z.infer<typeof creatorSchema>;

export function assertPinduoduoLoginPhone(displayedPhone: string, expectedPhone: string): void {
  if (!/^\d{3}[\d*]{4}\d{4}$/.test(displayedPhone) || !/^1\d{10}$/.test(expectedPhone) ||
    [...displayedPhone].some((digit, index) => digit !== "*" && digit !== expectedPhone[index])) {
    throw new Error("当前拼多多登录账号与后端配置手机号不一致，请切换到正确账号后重新启动");
  }
}

export function selectPinduoduoCreator(
  creators: PinduoduoCreatorAccount[],
  expectedName?: string,
): PinduoduoCreatorAccount {
  const name = expectedName?.trim();
  const matches = name ? creators.filter((creator) => creator.anchor_name === name) : creators;
  if (matches.length === 0) {
    throw new Error(name ? `未在当前登录账号下找到主播“${name}”，请检查登录账号和主播名称` : "当前登录账号下没有可用的主播");
  }
  if (matches.length !== 1) {
    throw new Error(name ? `当前账号下存在多个同名主播“${name}”，无法安全确定发布对象` : "当前账号下有多个主播，请在配置中填写主播名称");
  }
  const creator = matches[0]!;
  if (creator.upload_video !== true || creator.permit_operate !== true) {
    throw new Error(`主播“${creator.anchor_name}”没有可用的视频上传权限`);
  }
  return creator;
}

function isCreatorListResponse(response: Response): boolean {
  const url = new URL(response.url());
  return url.origin === PINDUODUO_MCN_ORIGIN && url.pathname === SIGNED_CREATORS_PATH;
}

// Retain only the site's request shape, never a cached login/permission result.
const creatorRequests = new WeakMap<Page, Record<string, unknown>>();

async function readCreatorOnPage(page: Page, options: PinduoduoDramaRuntimeOptions) {
  const read = async (endpoint: string, body: Record<string, unknown> = {}) => {
    options.signal?.throwIfAborted();
    return (await requestPinduoduoPageApi(page, endpoint, body)).body;
  };
  if (options.accountPhone) {
    const login = parsePinduoduoRead(z.object({ success: z.literal(true), result: z.object({ user_name: z.string() }) }), await read(USER_INFO_PATH), "读取登录账号");
    const name = login.result.user_name.trim();
    if (/^[\d*]+$/.test(name)) assertPinduoduoLoginPhone(name, options.accountPhone);
    else {
      const agency = parsePinduoduoRead(z.object({ success: z.literal(true), result: z.object({ agency_name: z.string() }) }), await read("/api/cafe/agency/base_info"), "核对机构信息");
      if (!options.accountProfileName?.trim() || agency.result.agency_name.trim() !== options.accountProfileName.trim() || !options.config?.creatorName?.trim())
        throw Error("当前拼多多机构与后端账号配置不一致，或缺少创作者名称，请核对机构与创作者配置后重新启动");
    }
  }
  const creators = new Map<string, PinduoduoCreatorAccount>();
  for (let pageNumber = 1; ; pageNumber++) {
    const { result } = parsePinduoduoRead(creatorListSchema, await read(SIGNED_CREATORS_PATH, { ...creatorRequests.get(page), page: pageNumber }), "读取签约达人列表");
    if (result.page !== pageNumber) throw Error("拼多多主播列表分页异常，已停止选择主播");
    for (const creator of result.model) creators.set(String(creator.anchor_uid), creator);
    if (result.page * result.page_size >= result.total) break;
    if (!result.model.length) throw Error("拼多多主播列表分页为空，无法确认发布对象");
  }
  return selectPinduoduoCreator([...creators.values()], options.config?.creatorName);
}

/** Read the site's own signed requests; a plain fetch of this endpoint can fail. */
export async function resolvePinduoduoCreator(
  context: BrowserContext,
  options: PinduoduoDramaRuntimeOptions,
  taskPage?: Page,
): Promise<PinduoduoCreatorAccount> {
  const page = taskPage ?? await context.newPage();
  try {
    if (new URL(page.url()).pathname.startsWith("/register")) throw new PinduoduoLoginRequiredError();
    if (taskPage && creatorRequests.has(page) && page.url().startsWith(PINDUODUO_MCN_ORIGIN + "/home/"))
      return await readCreatorOnPage(page, options);
    options.signal?.throwIfAborted();
    const creators = new Map<string, PinduoduoCreatorAccount>();
    let responsePromise = page.waitForResponse(isCreatorListResponse, { timeout: 30_000 });
    // Attach the rejection handler before navigation to avoid unhandled wait failures.
    void responsePromise.catch(() => undefined);
    const loginResponse = options.accountPhone ? page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === PINDUODUO_MCN_ORIGIN && url.pathname === USER_INFO_PATH;
    }, { timeout: 30_000 }) : undefined;
    void loginResponse?.catch(() => undefined);
    const agencyResponse = options.accountPhone ? page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === PINDUODUO_MCN_ORIGIN && url.pathname === "/api/cafe/agency/base_info";
    }, { timeout: 30_000 }) : undefined;
    void agencyResponse?.catch(() => undefined);
    await page.goto(PINDUODUO_CREATOR_MANAGEMENT_LIST_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    const signals = await readLoginSignals(page).catch(() => undefined);
    if (new URL(page.url()).pathname.startsWith("/register") || signals?.login)
      throw new PinduoduoLoginRequiredError();
    if (loginResponse) {
      const payload = parsePinduoduoRead(z.object({ success: z.literal(true), result: z.object({ user_name: z.string() }) }), await (await loginResponse).json(), "读取登录账号");
      const loginName = payload.result.user_name.trim();
      if (/^[\d*]+$/.test(loginName)) {
        assertPinduoduoLoginPhone(loginName, options.accountPhone!);
      } else {
        // user_name can be a nickname. Confirm the institution and exact creator instead.
        const agency = parsePinduoduoRead(
          z.object({ success: z.literal(true), result: z.object({ agency_name: z.string().trim().min(1) }) }),
          await (await agencyResponse!).json(), "核对机构信息",
        );
        if (!options.accountProfileName?.trim() || agency.result.agency_name !== options.accountProfileName.trim() || !options.config?.creatorName?.trim()) {
          throw new Error("当前拼多多机构与后端账号配置不一致，或缺少创作者名称，请核对机构与创作者配置后重新启动");
        }
      }
    }
    let previousPage = 0;
    while (true) {
      options.signal?.throwIfAborted();
      const response = await responsePromise;
      if (!response.ok()) throw new Error(`获取拼多多主播列表失败：HTTP ${response.status()}`);
      let data: z.infer<typeof creatorListSchema>;
      try {
        data = parsePinduoduoRead(creatorListSchema, await response.json(), "读取签约达人列表");
      } catch (error) {
        if (!(error instanceof PinduoduoReadError) || error.code !== "1050001" || previousPage) throw error;
        try {
          const body: unknown = response.request().postDataJSON();
          creatorRequests.set(page, body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {});
        } catch { creatorRequests.set(page, {}); }
        for (let retry = 1; retry <= 2; retry++) {
          log(options, "warn", "runtime", "读取签约达人列表暂时失败，仅重查接口", { code: error.code, attempt: retry });
          await delay(1500 * retry, undefined, { signal: options.signal });
          try { return await readCreatorOnPage(page, options); }
          catch (next) {
            if (!(next instanceof PinduoduoReadError) || next.code !== "1050001") throw next;
          }
        }
        throw new SignedCreatorListUnavailable(error.code, "读取签约达人列表", "系统异常");
      }
      const { result } = data;
      if (result.page !== previousPage + 1) throw new Error("拼多多主播列表分页异常，已停止选择主播");
      previousPage = result.page;
      for (const creator of result.model) creators.set(String(creator.anchor_uid), creator);
      if (result.page * result.page_size >= result.total) break;
      if (result.model.length === 0) throw new Error("拼多多主播列表分页为空，无法确认发布对象");
      await clickNextCreatorPage(page, () => {
        responsePromise = page.waitForResponse(isCreatorListResponse, { timeout: 30_000 });
        void responsePromise.catch(() => undefined);
      });
    }
    const creator = selectPinduoduoCreator([...creators.values()], options.config?.creatorName);
    try {
      const body: unknown = (await responsePromise).request().postDataJSON();
      creatorRequests.set(page, body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {});
    } catch { creatorRequests.set(page, {}); }
    log(options, "info", "runtime", "resolved Pinduoduo creator from signed author list", {
      accountProfileName: options.accountProfileName,
      creatorName: creator.anchor_name,
      creatorUid: String(creator.anchor_uid),
      creatorId: creator.room_id,
    });
    return creator;
  } catch (error) {
    const signals = await readLoginSignals(page).catch(() => undefined);
    if (isPinduoduoLoginRequired(error) || new URL(page.url()).pathname.startsWith("/register") || signals?.login) {
      await options.onLoginState?.("login-required");
      throw error instanceof PinduoduoLoginRequiredError ? error : new PinduoduoLoginRequiredError(undefined, { cause: error });
    }
    throw error;
  } finally {
    if (!taskPage) await page.close().catch(() => undefined);
  }
}

async function clickNextCreatorPage(page: Page, beforeClick: () => void): Promise<void> {
  const next = page.locator('[title="下一页"], [aria-label="下一页"], [data-testid="beast-core-pagination-next"]').first();
  await next.waitFor({ state: "visible", timeout: 10_000 });
  beforeClick();
  await next.click({ timeout: 10_000 });
}
