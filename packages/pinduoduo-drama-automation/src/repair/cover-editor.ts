import type { Page, Request, Route } from "playwright";
import { setTimeout as delay } from "node:timers/promises";
import { PINDUODUO_MCN_ORIGIN as origin } from "../shared/constants.js";
import { rejectedCoverTitle } from "./cover-rejection.js";
import type { Topic } from "./episode-api.js";

const editors = new WeakMap<Page, { uid: string; topic: string; title: string }>();
export async function openCoverEditor(page: Page, uid: string, topic: string, title: string) {
  const previous = editors.get(page);
  const titleInput = page.getByPlaceholder("请输入短剧的标题", { exact: true });
  if (!(previous?.uid === uid && previous.topic === topic && previous.title === title &&
        await titleInput.isVisible() && await titleInput.inputValue() === title)) {
    const manage = origin + "/home/creator/shortplayManage?uid=" + uid;
    if (page.url() !== manage) await page.goto(manage, { waitUntil: "load" });
    else if (await titleInput.isVisible()) await page.getByRole("button", { name: "取消", exact: true }).click();
    const filter = page.getByPlaceholder("请输入短剧标题", { exact: true });
    await filter.waitFor({ state: "visible", timeout: 15_000 });
    await filter.fill(title);
    await filter.press("Enter");
    const heading = page.getByText(title, { exact: true });
    await heading.waitFor({ state: "visible", timeout: 15_000 });
    if (await heading.count() !== 1) throw Error("短剧列表存在同名结果，不能安全选择封面编辑页面");
    const card = heading.locator('xpath=ancestor::div[.//*[normalize-space()="编辑"]][1]');
    const edit = card.getByText("编辑", { exact: true });
    if (await edit.count() !== 1) throw Error("未找到唯一的原剧编辑入口");
    const requested = page.waitForResponse(response => {
      const url = new URL(response.url());
      if (url.origin !== origin || url.pathname !== "/mms/gaia/topic/query/detail") return false;
      const body = response.request().postDataJSON() as { topic_id?: unknown } | null;
      return String(body?.topic_id) === topic;
    }, { timeout: 15_000 });
    void requested.catch(() => undefined);
    await edit.click();
    const response = await requested, payload = await response.json();
    if (!response.ok() || payload?.success !== true || String(payload.result?.topic_id) !== topic || payload.result?.topic_title !== title)
      throw Error("编辑页面读取的短剧身份与任务不一致");
    await titleInput.waitFor({ state: "visible", timeout: 10_000 });
    if (await titleInput.inputValue() !== title) throw Error("编辑页剧名与任务不一致");
    editors.set(page, { uid, topic, title });
  }
  const alerts = [...new Set((await page.getByText(/^短剧审核未通过，请修改/).allTextContents())
    .map(text => text.trim()).filter(Boolean))];
  return { alerts, titleInput };
}

function platformImageUrl(raw: string) {
  const url = new URL(raw);
  return ["http:", "https:"].includes(url.protocol) &&
    /(^|\.)(pddpic|pddugc|pinduoduo)\.com$/i.test(url.hostname) &&
    !url.port && !url.username && !url.password;
}

// The native SDK consumes the store_image response's url unchanged. A local
// blob preview is not this receipt and cannot establish the saved remote URL.
export function coverUploadReceipt(raw: unknown) {
  const data = raw as { url?: unknown; success?: unknown; error_code?: unknown; errorCode?: unknown } | null;
  if (!data || data.success === false || data.error_code || data.errorCode ||
      typeof data.url !== "string" || !platformImageUrl(data.url))
    throw Error("平台封面上传未返回有效的图片地址，未提交保存");
  return data.url;
}

export function coverSaveTarget(raw: unknown, uid: string, detail: Topic, protocol: { version: string; ids: number[] }, uploadedCover?: string) {
  const body = raw as Record<string, unknown> | null;
  if (!body || String(body.anchor_uid) !== uid || String(body.topic_id) !== detail.topic_id ||
      body.title !== detail.topic_title || JSON.stringify(body.feed_ids) !== JSON.stringify(detail.order) ||
      body.protocol_ver !== protocol.version || JSON.stringify(body.video_protocol_ids) !== JSON.stringify(protocol.ids) ||
      JSON.stringify(body.topic_apply || {}) !== JSON.stringify(detail.topic_apply || {}) ||
      body.creator_type !== detail.creator_type || typeof body.cover !== "string" || body.cover === detail.topic_cover)
    throw Error("封面保存请求的账号、剧名、原剧、集序或协议变化，已阻止提交");
  const cover = new URL(body.cover);
  if (!platformImageUrl(body.cover))
    throw Error(`封面上传地址不是支持的平台图片地址（协议 ${cover.protocol}，域名 ${cover.hostname}），已阻止保存`);
  if (uploadedCover !== undefined && body.cover !== uploadedCover)
    throw Error("保存的封面地址与本次平台上传回执不一致，已阻止保存");
  return body.cover;
}

export async function saveCoverEditor(page: Page, uid: string, detail: Topic, file: string,
  protocol: { version: string; ids: number[] }, verify: () => Promise<void>, onIntent: (url: string) => Promise<void>, onAccepted?: () => Promise<void>,
  onTitleRejected?: (reason: string) => Promise<void>) {
  await openCoverEditor(page, uid, detail.topic_id, detail.topic_title);
  const oldPreviews = await page.locator('img[src^="blob:"]').evaluateAll(images => images.map(img => img.getAttribute("src")));
  const uploads = new Set<Request>();
  const observe = (request: Request) => {
    const url = new URL(request.url());
    if (request.method() === "POST" && url.pathname === "/v3/store_image" && platformImageUrl(request.url())) {
      try { if (request.frame() === page.mainFrame()) uploads.add(request); }
      catch { /* A worker request has no matching editor frame. */ }
    }
  };
  page.on("request", observe);
  let uploadedCover: string;
  try {
    const receipt = page.waitForResponse(response => uploads.has(response.request()), { timeout: 120_000 });
    void receipt.catch(() => undefined);
    await page.locator('input[data-testid="beast-core-upload-input"][type="file"][accept*=".jpg"]').setInputFiles(file);
    const response = await receipt;
    if (!response.ok()) throw Error(`平台封面上传失败（HTTP ${response.status()}），未提交保存`);
    uploadedCover = coverUploadReceipt(await response.json());
    await page.waitForFunction(previous => [...document.querySelectorAll('img[data-retry-status="success"][src^="blob:"]')]
      .some(img => !previous.includes(img.getAttribute("src"))), oldPreviews, { timeout: 120_000 });
    // The native editor removes its preview/trigger while isUploading is true.
    await page.getByText("更换封面", { exact: true }).waitFor({ state: "visible", timeout: 120_000 });
  } finally {
    page.off("request", observe);
  }
  const consent = page.getByRole("checkbox").filter({ visible: true });
  if (await consent.count() === 1 && !await consent.isChecked()) await consent.check();
  const matches = (url: URL) => url.origin === origin && url.pathname === "/mms/gaia/topic/edit";
  let blocked: Error | undefined, target: string | undefined;
  const guard = async (route: Route) => {
    try {
      if (route.request().method() !== "POST" || target) throw Error("禁止重复保存封面");
      await verify();
      target = coverSaveTarget(route.request().postDataJSON(), uid, detail, protocol, uploadedCover);
      await onIntent(target);
      await route.fallback();
    } catch (error) {
      blocked = error instanceof Error ? error : Error(String(error));
      await route.abort("blockedbyclient");
    }
  };
  await page.route(matches, guard);
  const start = Date.now();
  try {
    const response = page.waitForResponse(value => matches(new URL(value.url())) && value.request().method() === "POST", { timeout: 30_000 });
    void response.catch(() => undefined);
    await page.getByRole("button", { name: "保存", exact: true }).click();
    const result = await response.catch(error => { throw blocked ?? error; });
    const payload = await result.json().catch(() => undefined);
    if (!result.ok() || payload?.success !== true || payload.result?.warnCode || payload.result?.warn_code) {
      const message = String(payload?.error_msg || payload?.errorMsg || "封面保存结果未确认，后台将回读核对，禁止重复保存");
      const rejection = rejectedCoverTitle(message);
      if (target && rejection) await onTitleRejected?.(rejection);
      throw Error(message);
    }
    if (!target) throw Error("未收到封面保存请求");
    await onAccepted?.();
    return target;
  } finally {
    await delay(Math.max(0, 10050 - (Date.now() - start)));
    await page.unroute(matches, guard);
    editors.delete(page);
  }
}
