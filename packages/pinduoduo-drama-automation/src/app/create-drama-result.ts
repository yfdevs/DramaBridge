import type { Locator, Page, Request, Response } from "playwright";
import { PinduoduoSubmissionRejected } from "../shared/submission.js";

export function assertPinduoduoDramaTitle(title: string): void {
  // The native form uses getByteLen: Chinese characters count as two, not UTF-8 bytes.
  const length = title.replace(/[\u0100-\uffff]/g, "aa").length;
  if (!title.trim() || length > 46) {
    throw new Error(`PINDUODUO_DRAMA_TITLE_INVALID: 短剧标题不能为空且最多46字符（中文按2字符计），当前${length}字符；请修正剧名，不能自动截断`);
  }
}

export function readPinduoduoCreatedTopicId(payload: unknown): string {
  const body = payload as { success?: boolean; errorMsg?: string; error_msg?: string; result?: unknown } | null;
  if (body?.success !== true) {
    const message = `PINDUODUO_DRAMA_CREATE_REJECTED: ${body?.errorMsg || body?.error_msg || "平台未确认创建成功"}`;
    if (body?.success === false && body.result == null) throw new PinduoduoSubmissionRejected(message);
    throw new Error(message);
  }
  const id = body.result;
  if ((typeof id !== "string" && typeof id !== "number") || !/^[1-9]\d*$/.test(String(id)) ||
      (typeof id === "number" && !Number.isSafeInteger(id))) {
    throw new Error("PINDUODUO_DRAMA_CREATE_UNCONFIRMED: 创建接口未返回有效短剧ID，请核对平台，禁止直接重复创建");
  }
  return String(id);
}

/** Observe before clicking, because the native toast may disappear within two seconds. */
export async function confirmPinduoduoDramaCreation(
  page: Page,
  panel: Locator,
  titleInput: Locator,
  title: string,
  options: { timeoutMs?: number; onCreated?: (topic: string) => Promise<void> } = {},
): Promise<string> {
  const expectedUid = new URL(page.url()).searchParams.get("uid");
  let createdId: string | undefined;
  let receipt: Promise<void> | undefined;
  let error: Error | undefined;
  const failed = (request: Request) => {
    const url = new URL(request.url());
    if (url.origin === "https://mcn.pinduoduo.com" && url.pathname === "/mms/gaia/topic/short_play/create" && request.method() === "POST") {
      error = new Error(`PINDUODUO_DRAMA_CREATE_UNCONFIRMED: 创建请求网络异常（${request.failure()?.errorText || "连接中断"}），请先核对平台是否已创建，禁止直接重复创建`);
    }
  };
  const observe = (response: Response) => {
    const url = new URL(response.url());
    if (url.origin !== "https://mcn.pinduoduo.com" || url.pathname !== "/mms/gaia/topic/short_play/create" || response.request().method() !== "POST") return;
    receipt = (async () => {
      const request = response.request().postDataJSON() as { title?: string; anchor_uid?: unknown; uid?: unknown };
      const uid = request.anchor_uid ?? request.uid;
      if (request.title !== title || !expectedUid || String(uid) !== expectedUid) {
        throw new Error("PINDUODUO_DRAMA_CREATE_REQUEST_MISMATCH: 创建请求的剧名或账号不匹配，请核对平台，禁止重复创建");
      }
      const payload = await response.json().catch(() => undefined);
      if (!response.ok()) {
        // An explicit rejection is different from a lost/ambiguous receipt.
        // Keep the platform's reason even for HTTP 400; never infer rejection
        // from the status code alone.
        if (payload?.success === false && payload.result == null) readPinduoduoCreatedTopicId(payload);
        throw new Error(`PINDUODUO_DRAMA_CREATE_HTTP_ERROR: HTTP ${response.status()}，请先核对是否已创建`);
      }
      const id = readPinduoduoCreatedTopicId(payload);
      // A slow or stuck bind dialog must not lose a confirmed creation receipt.
      await options.onCreated?.(id);
      createdId = id;
    })().catch(reason => { error = reason instanceof Error ? reason : new Error(String(reason)); });
  };
  page.on("response", observe);
  page.on("requestfailed", failed);
  try {
    await panel.getByRole("button", { name: "确认创建", exact: true }).click({ timeout: 10_000 });
    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    while (Date.now() < deadline) {
      if (error) throw error;
      // Hidden form alone may mean cancellation/navigation. Require the actual create response too.
      if (createdId && !(await titleInput.isVisible().catch(() => true))) return createdId;
      const validation = page.getByText(/^(封面上传中[.…]*|请输入短剧的标题|短剧标题长度不可超过46字符|请选择短剧封面|暂未阅读并同意活动协议，无法创建短剧。|当前短剧未完成付费配置|服务器繁忙，请稍后再试)$/).filter({ visible: true });
      if (await validation.count()) throw new Error(`PINDUODUO_DRAMA_CREATE_VALIDATION: ${(await validation.first().innerText()).trim()}`);
      await page.waitForTimeout(100);
    }
    if (createdId) throw new Error(`PINDUODUO_DRAMA_CREATED_BIND_PENDING: 短剧已创建（ID=${createdId}），但页面未完成视频关联，请从已有短剧关联，禁止重复创建`);
    throw new Error("PINDUODUO_DRAMA_CREATE_UNCONFIRMED: 未收到明确创建结果，请核对平台是否已有同名短剧，禁止直接重复创建");
  } finally {
    page.off("response", observe);
    page.off("requestfailed", failed);
    await receipt;
  }
}
