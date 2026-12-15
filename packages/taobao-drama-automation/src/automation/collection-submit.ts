import type { Locator, Page, Request, Response } from "playwright";
import { TAOBAO_DRAMA_MIN_SETTLE_MS } from "../shared/constants.js";
import { log } from "../shared/logger.js";
import type { TaobaoCollectionUploadPlan } from "../shared/collection-resume.js";
import type { TaobaoDramaRuntimeOptions } from "../shared/types.js";
import { waitForTaobaoHumanVerification } from "./human-verification.js";

export type VerifyCollection = (collectionId?: string) => Promise<TaobaoCollectionUploadPlan | undefined>;

type Receipt = { id?: string; rejection?: string; diagnostic?: string };

function text(value: unknown) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 300) : "";
}

export function parseCollectionReceipt(body: string): Receipt {
  // MTOP returns JSON or JSONP. Transport SUCCESS can still wrap a business rejection.
  const payload = JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1));
  const data = payload?.data;
  const ret: string[] = Array.isArray(payload?.ret) ? payload.ret.map(text) : [];
  const failed = ret.find(item => item && !item.startsWith("SUCCESS"));
  const reason = text(data?.errorMsg) || text(data?.message) || text(payload?.errorMsg) || text(payload?.message) || failed;
  if (failed && !failed.startsWith("FAIL_BIZ")) return { diagnostic: reason };
  if (data?.fail === true || data?.success === false || failed?.startsWith("FAIL_BIZ")) {
    return { rejection: reason || "淘宝明确返回创建失败，未提供具体原因" };
  }
  const id = data?.model?.collectionId ?? data?.collectionId ?? data?.model;
  if ((typeof id === "string" || Number.isSafeInteger(id)) && /^[1-9]\d*$/.test(String(id))) {
    return { id: String(id) };
  }
  return { diagnostic: reason || "创建接口未返回有效的合集 ID" };
}

async function watchNotices(page: Page) {
  // Capture short-lived error toasts between polling ticks. Ignore pre-existing messages.
  return page.evaluateHandle(() => {
    const selector = ".tbd-message-error,.ant-message-error,.next-message-error,.semi-toast-error,[role=alert]";
    const seen = new WeakMap<Element, string>();
    for (const node of document.querySelectorAll(selector)) seen.set(node, node.textContent?.trim() ?? "");
    const state = { error: "" };
    const observer = new MutationObserver(() => {
      for (const node of document.querySelectorAll(selector)) {
        const value = node.textContent?.trim() ?? "";
        if (value && value !== seen.get(node) && node.getClientRects().length &&
            (node.matches("[class*='-error']") || /失败|不允许|错误|重复|不能|不符合|请填写|已存在|违规/.test(value))) {
          state.error = value.slice(0, 300);
        }
        seen.set(node, value);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    return { state, observer };
  });
}

async function clickSubmit(page: Page, button: Locator, beforeClick: () => Promise<void>) {
  // Disable hit testing only for the draggable helper during this click. Keep
  // Playwright's normal actionability checks for real dialogs and verification.
  const style = await page.addStyleTag({
    content: '[class*="PendantWrapper_"].scenario-widget, [class*="PendantWrapper_"].scenario-widget * { pointer-events: none !important; }',
  });
  try {
    await button.click({ trial: true, timeout: 30_000 });
    await beforeClick();
    await button.click({ timeout: 30_000 });
  } finally {
    await style.evaluate(node => { node.parentNode?.removeChild(node); }).catch(() => undefined);
    await style.dispose();
  }
}

export async function submitTaobaoCollection(
  page: Page, options: TaobaoDramaRuntimeOptions, verify: VerifyCollection, validationSelector: string,
) {
  const button = page.getByRole("button", { name: /^\s*(?:确认创建|创建合集|创建)\s*$/ }).filter({ visible: true }).last();
  const dialog = page.locator(".next-dialog:visible,.ant-modal:visible,.tbd-modal:visible,.semi-modal:visible,[role=dialog]:visible")
    .filter({ hasText: /创建/ }).last();
  const confirm = dialog.getByRole("button", { name: /^\s*(?:确认创建|确定|确认)\s*$/ }).filter({ visible: true }).last();
  await waitForTaobaoHumanVerification(page, options);
  const notices = await watchNotices(page);
  let request: Request | undefined;
  let receipt: Receipt = {};
  let clickedAt = 0;
  let confirmedDialog = false;
  const observeRequest = (candidate: Request) => {
    const url = new URL(candidate.url());
    if (!clickedAt || candidate.method() === "OPTIONS" || !url.hostname.endsWith(".taobao.com") ||
        !/^\/h5\/mtop\.taobao\.gcm\.collection\.create\//i.test(url.pathname)) return;
    request = candidate;
    receipt = { diagnostic: "已发出创建请求，尚未收到结果" };
  };
  const observeResponse = async (response: Response) => {
    if (response.request() !== request) return;
    let parsed: Receipt;
    try {
      parsed = response.ok() ? parseCollectionReceipt(await response.text())
        : { diagnostic: `创建接口返回 HTTP ${response.status()}` };
    } catch {
      parsed = { diagnostic: "未能读取创建接口的响应" };
    }
    if (response.request() === request) receipt = parsed;
  };
  const observeFailure = (candidate: Request) => {
    if (candidate === request) receipt = { diagnostic: "创建请求中断，未收到淘宝确认" };
  };
  page.on("request", observeRequest);
  page.on("response", observeResponse);
  page.on("requestfailed", observeFailure);
  const click = async (target: Locator) => {
    await clickSubmit(page, target, async () => {
      if (!clickedAt) await options.onSubmitCheckpoint?.({ kind: "collection", state: "submitting" });
      clickedAt = Date.now();
    });
    clickedAt = Date.now();
    const action = confirmedDialog ? "已确认创建弹窗" : "已点击合集创建按钮";
    log(options, `[taobao-drama] ${action}，等待淘宝确认并保留页面至少 10 秒`);
  };
  try {
    await click(button);
    let deadline = clickedAt + 60_000;
    let nextCheck = 0;
    let validation = "";
    let toast = "";
    let verificationFailure = "";
    while (Date.now() < deadline) {
      deadline += await waitForTaobaoHumanVerification(page, options);
      toast ||= text(await notices.evaluate(handle => handle.state.error).catch(() => ""));
      if (!request && !validation) {
        validation = (await page.locator(validationSelector).allInnerTexts().catch(() => [])).map(text).filter(Boolean).join("；");
        if (!validation && await page.locator("[aria-invalid=true]:visible").count().catch(() => 0)) {
          validation = "存在未通过校验的字段";
        }
      }
      if (!confirmedDialog && !request && !validation && !toast && await confirm.isVisible().catch(() => false)) {
        confirmedDialog = true;
        await click(confirm);
        deadline = clickedAt + 60_000;
        continue;
      }
      if (Date.now() - clickedAt >= TAOBAO_DRAMA_MIN_SETTLE_MS && Date.now() >= nextCheck) {
        if (receipt.rejection || (!request && validation)) {
          await options.onSubmitCheckpoint?.({ kind: "collection", state: "rejected" });
          if (receipt.rejection) throw new Error(`TAOBAO_DRAMA_COLLECTION_CREATE_REJECTED: ${receipt.rejection}`);
          throw new Error(`TAOBAO_DRAMA_COLLECTION_FORM_INVALID: ${validation}`);
        }
        // Button state, navigation and toasts alone never authorize another submission.
        let plan: TaobaoCollectionUploadPlan | undefined;
        try {
          plan = await verify(receipt.id);
        } catch (error) {
          verificationFailure = `合集复核失败：${text(error instanceof Error ? error.message : String(error))}`;
          break;
        }
        if (receipt.rejection) continue;
        if (plan && (!receipt.id || plan.collectionId === receipt.id)) {
          await options.onSubmitCheckpoint?.({ kind: "collection", state: "confirmed", collectionId: plan.collectionId });
          log(options, "[taobao-drama] 合集详情已核实，10 秒等待已完成", { collectionId: plan.collectionId });
          return plan;
        }
        if (toast) break;
        nextCheck = Date.now() + 5_000;
      }
      await page.waitForTimeout(250);
    }
    const details = [toast && `淘宝页面提示：${toast}`, receipt.diagnostic, verificationFailure,
      receipt.id && `合集 ID：${receipt.id}`, !request && "未观察到创建请求"].filter(Boolean);
    throw new Error(`TAOBAO_DRAMA_COLLECTION_CREATE_RESULT_NOT_RECOGNIZED: ${details.join("；") || "尚未查到匹配的合集"}`);
  } finally {
    page.off("request", observeRequest);
    page.off("response", observeResponse);
    page.off("requestfailed", observeFailure);
    await notices.evaluate(state => state.observer.disconnect()).catch(() => undefined);
    await notices.dispose();
    if (clickedAt && !page.isClosed()) {
      const remaining = TAOBAO_DRAMA_MIN_SETTLE_MS - (Date.now() - clickedAt);
      if (remaining > 0) await page.waitForTimeout(remaining);
    }
  }
}
