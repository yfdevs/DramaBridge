import type { Page, Request, Response, Route } from "playwright";
import { PINDUODUO_MCN_ORIGIN } from "../shared/constants.js";

import { PinduoduoSubmissionRejected } from "../shared/submission.js";

const PUBLISH_PATH = "/mms/backbone/mcn/video/publish";

/** Publishing is accepted only when the platform acknowledges every video. */
export function verifyPinduoduoPublishResponse(payload: unknown, expectedCount: number): string[] {
  const body = payload as {
    success?: boolean; errorMsg?: string; error_msg?: string;
    result?: { feedIds?: unknown[]; warnCode?: number; warnMsg?: string; warn_code?: number; warn_msg?: string };
  } | null;
  if (body?.success !== true) {
    const message = `PINDUODUO_PUBLISH_REJECTED: ${body?.errorMsg || body?.error_msg || "平台未确认发布成功"}`;
    if (body?.success === false && body.result == null) throw new PinduoduoSubmissionRejected(message);
    throw new Error(message);
  }
  const result = body.result;
  const warning = result?.warnCode || result?.warn_code;
  if (warning) throw new Error(`PINDUODUO_PUBLISH_WARNING: ${result?.warnMsg || result?.warn_msg || `平台警告 ${warning}`}，请核对发布及短剧绑定结果`);
  const ids = result?.feedIds;
  if (!Array.isArray(ids) || ids.length !== expectedCount || new Set(ids.map(String)).size !== expectedCount ||
      ids.some(id => (typeof id !== "string" && !Number.isSafeInteger(id)) || !/^[1-9]\d*$/.test(String(id)))) {
    throw new Error(`PINDUODUO_PUBLISH_RESULT_INCOMPLETE: 期望 ${expectedCount} 条视频，平台返回 ${ids?.length ?? 0} 个视频ID，请核对发布结果`);
  }
  return ids.map(String);
}

export function videoDescription(fileName: string): string {
  const description = fileName.replace(/\.[^.]+$/, "").trim();
  if (!description) throw Error(`视频文件名缺少描述：${fileName}`);
  return description;
}

export async function publishAllUploadedVideos(
  page: Page,
  onFinalSubmit?: () => void,
  options: { timeoutMs?: number; beforeSend?: (body: unknown) => Promise<void> } = {},
): Promise<string[]> {
  const labels = await page.locator("p", { hasText: /^\s*文件名：/ }).allTextContents();
  const descriptions = labels.map(label => videoDescription(label.replace(/^\s*文件名：/, "").trim()));
  const expectedCount = descriptions.length;
  const expectedUid = new URL(page.url()).searchParams.get("uid");
  if (!expectedCount) throw new Error("PINDUODUO_PUBLISH_EMPTY: 没有待发布的视频卡片");
  const publishButton = page.getByRole("button", { name: "一键发布", exact: true }).filter({ visible: true }).last();
  await publishButton.waitFor({ state: "visible", timeout: 60_000 });

  let acknowledged: string[] | undefined;
  let agreementClicked = false;
  let responseError: Error | undefined;
  let requestObserved = false;
  const matchesPublish = (url: URL) => url.origin === PINDUODUO_MCN_ORIGIN && url.pathname === PUBLISH_PATH;
  let guardedRequest: Request | undefined;
  let active = true;
  const onResponse = (response: Response) => {
    if (!matchesPublish(new URL(response.url())) || response.request().method() !== "POST") return;
    if (response.request() !== guardedRequest) return;
    requestObserved = true;
    void (async () => {
      const request = response.request().postDataJSON() as { feeds?: unknown[]; uid?: string };
      if (request.feeds?.length !== expectedCount || !expectedUid || String(request.uid) !== expectedUid) {
        throw new Error("PINDUODUO_PUBLISH_REQUEST_MISMATCH: 发布请求的账号或视频数量与当前批次不一致");
      }
      if (!response.ok()) throw new Error(`PINDUODUO_PUBLISH_HTTP_ERROR: HTTP ${response.status()}，请核对发布结果`);
      acknowledged = verifyPinduoduoPublishResponse(await response.json(), expectedCount);
    })().catch(error => { responseError = error instanceof Error ? error : new Error(String(error)); });
  };
  const onRequestFailed = (request: Request) => {
    if (request === guardedRequest && !responseError) {
      responseError = new Error("PINDUODUO_PUBLISH_UNCONFIRMED: 发布请求中断，请核对平台结果，禁止自动重复发布");
    }
  };
  const guard = async (route: Route) => {
    if (route.request().method() !== "POST") return route.fallback();
    if (!active || guardedRequest) return route.abort();
    guardedRequest = route.request();
    try {
      const body = guardedRequest.postDataJSON() as { uid?: unknown; feeds?: { desc?: unknown }[] };
      if (!expectedUid || String(body?.uid) !== expectedUid || !Array.isArray(body.feeds) || body.feeds.length !== expectedCount) {
        throw Error("发布账号或视频数量与当前批次不一致，已拦截");
      }
      // Sabo can display text before it reaches the publish model.
      for (const [index, expected] of descriptions.entries()) {
        const desc = body.feeds[index]?.desc;
        if (typeof desc !== "string" || desc.trim() !== expected) {
          throw Error(`第 ${index + 1} 条视频描述为空或与文件名不符，已拦截：${expected}`);
        }
      }
      await options.beforeSend?.(body);
      if (!active) return route.abort();
      await route.fallback();
    } catch (error) {
      responseError = error instanceof Error ? error : new Error(String(error));
      await route.abort().catch(() => undefined);
    }
  };
  await page.route(matchesPublish, guard);
  page.on("requestfailed", onRequestFailed);
  page.on("response", onResponse);
  try {
    await publishButton.click({ timeout: 60_000 });
    onFinalSubmit?.();
    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    while (Date.now() < deadline) {
      if (responseError) throw responseError;
      if (acknowledged) return acknowledged;
      if (guardedRequest) {
        await page.waitForTimeout(250);
        continue;
      }
      const incomplete = page.getByText(/你有未上传完成的作品.*立即发布将会丢失.*继续发布吗？/).filter({ visible: true }).last();
      if (await incomplete.isVisible().catch(() => false)) {
        await incomplete.locator("xpath=ancestor::*[.//button][1]").getByRole("button", { name: /^(取消|返回|继续等待|暂不发布)$/ }).first().click();
        throw new Error("PINDUODUO_UPLOAD_INCOMPLETE_WARNING: 平台提示仍有视频未上传完成，已停止发布");
      }
      const validation = page.getByText(/^(请选择内容声明|当前无可发布的视频|请检查是否有图片未上传成功|正在上传中，请稍后操作)$/).filter({ visible: true });
      if (await validation.count()) {
        throw new Error(`PINDUODUO_PUBLISH_VALIDATION: ${(await validation.first().innerText()).trim()}`);
      }
      const agreementButton = page.getByRole("button", { name: "同意并发布", exact: true }).filter({ visible: true });
      const agreement = await agreementButton.count()
        ? agreementButton
        : page.getByText("同意并发布", { exact: true }).filter({ visible: true });
      if (await agreement.count() === 1) {
        if (!agreementClicked) {
          await agreement.click();
          agreementClicked = true;
          onFinalSubmit?.();
        }
      } else {
        const confirm = page.locator('[role="dialog"], [data-testid="beast-core-modal"]').filter({ visible: true })
          .getByRole("button", { name: /^(确定|确认|确认发布|发布)$/ }).filter({ visible: true });
        if (await confirm.count() === 1) {
          await confirm.click();
          onFinalSubmit?.();
        }
        const reminder = page.getByText("发布提醒", { exact: true }).filter({ visible: true });
        if (await reminder.isVisible().catch(() => false)) {
          const understood = page.getByRole("button", { name: "我知道了", exact: true }).filter({ visible: true });
          if (await understood.count() === 1) await understood.click();
        }
      }
      await page.waitForTimeout(250);
    }
    throw new Error(requestObserved
      ? "PINDUODUO_PUBLISH_UNCONFIRMED: 已收到发布响应，但未确认本批全部视频，请核对平台结果"
      : "PINDUODUO_PUBLISH_UNCONFIRMED: 未收到发布接口响应，请检查页面提示及网络，禁止自动重复发布");
  } finally {
    // A guarded page is dedicated to one batch. Keep blocking retries even on retained failure pages.
    active = false;
    page.off("response", onResponse);
    page.off("requestfailed", onRequestFailed);
  }
}
