import type { Page } from "playwright";
import { closeCompletedPage } from "./browser-page.js";
import { setUploadAsset } from "./browser-rights.js";
import { verifyYoutubeStudioChannel } from "./studio-verification.js";
import { verifyYoutubeStudioUpload } from "./studio-upload-verification.js";

export type YoutubeBrowserUpload = { file: string; title: string; description: string; tags: string[]; privacy: "private" | "unlisted" | "public"; uploadKey: string; rightsManagement?: boolean; contentIdMatching?: boolean; episode?: boolean };
export type YoutubeUploadCheckpoint = { videoId: string; confirmed: boolean };
type YoutubeUploadHost = {
  assertActive(): Promise<void>;
  beforeFileTransfer?(): void;
  onCleanupWarning?(message: string): void;
  revalidateChannel?(): Promise<void>;
  progress(percent: number | undefined, message: string): Promise<void>;
  channelId?: string;
  checkpoint(value: YoutubeUploadCheckpoint): void;
};

const visibilityLabels = {
  private: /^(私享|私密|私人|Private)$/i,
  unlisted: /^(不公开(?:列出)?|不公開|非公开|Unlisted)$/i,
  public: /^(公开|公開|Public)$/i,
};

export function youtubeStudioUploadUrl(channelId: string) {
  if (!/^UC[A-Za-z0-9_-]{22}$/.test(channelId)) throw new Error("无效的频道编号");
  const url = new URL(`https://studio.youtube.com/channel/${channelId}/videos/upload`);
  url.searchParams.set("d", "ud");
  url.searchParams.set("filter", "[]");
  url.searchParams.set("sort", JSON.stringify({ columnType: "date", sortOrder: "DESCENDING" }));
  return url.href;
}

function savedVideoRow(page: Page, videoId: string, request: YoutubeBrowserUpload) {
  const edit = `/video/${videoId}/edit`;
  return page.locator("ytcp-video-row").filter({
    has: page.locator(`a[href="${edit}"], a[href="https://studio.youtube.com${edit}"]`),
  }).filter({ has: page.getByRole("link", { name: request.title, exact: true }).filter({visible:true}) })
    .filter({ has: page.locator(".tablecell-visibility").getByText(visibilityLabels[request.privacy]).filter({visible:true}) })
    .filter({ hasNot: page.locator(".tablecell-visibility").getByText(/^(草稿|修改草稿|编辑草稿|Draft|Edit draft)$/i).filter({visible:true}) });
}

/** Search the verified channel's content through its visible UI only. */
async function findSavedYoutubeUploadInContent(page: Page, channelId: string, videoId: string,
  request: YoutubeBrowserUpload, assertActive: () => Promise<void>, progress: (message: string) => Promise<void>) {
  const deadline = Date.now() + 90_000;
  const rows = page.locator("ytcp-video-row");
  const signature = () => rows.evaluateAll(nodes => nodes.map(row =>
    row.querySelector('a[href*="/video/"]')?.getAttribute("href") ?? "").join("|"));
  const waitForChangedRows = async (previous: string) => {
    const transitionDeadline = Math.min(deadline, Date.now() + 15_000);
    while (Date.now() < transitionDeadline) {
      await assertActive();
      const current = await signature();
      if (current && current !== previous) return;
      await page.waitForTimeout(250);
    }
    throw new Error(`网页上传结果待核对，视频编号 ${videoId}。频道列表切换后尚未加载出新内容，已停止重复上传。`);
  };
  let inspected = 0;
  for (const kind of ["视频", "Shorts"]) {
    if (kind === "Shorts") {
      const tab = page.getByRole("tab", {name:/^Shorts$/i});
      if (!await tab.isVisible()) break;
      await assertActive();
      await progress(`正在切换 Shorts 列表核对视频 ${videoId}`);
      await tab.click();
      // Empty Shorts lists are valid. The tab selection itself must complete;
      // matching rows below still have to prove ID, title and visibility.
      try {
        await page.getByRole("tab", {name:/^Shorts$/i,selected:true}).waitFor({state:"visible",timeout:15_000});
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
        throw new Error(`网页上传结果待核对，视频编号 ${videoId}。Shorts 列表切换尚未完成，已停止重复上传。`);
      }
      await verifyYoutubeStudioChannel(page, channelId);
    }
    // Reserve part of the scan budget for Shorts even on large channels.
    for (let index = 1; index <= 10 && inspected < 20 && Date.now() < deadline; index++) {
      inspected++;
      await assertActive();
      await progress(`正在核对${kind}列表第 ${index} 页，视频编号 ${videoId}`);
      try {
        await savedVideoRow(page, videoId, request).waitFor({state:"visible",timeout:3_000});
        return true;
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
      }
      await assertActive();
      // The target is already on this page. Read its full persisted details
      // next instead of scanning unrelated pages when metadata does not match.
      if (await rows.filter({has:page.locator(`a[href="/video/${videoId}/edit"], a[href="https://studio.youtube.com/video/${videoId}/edit"]`)}).count()) return false;
      const next = page.getByRole("button", {name:/^(转到下一页|Go to next page|Next page)$/i});
      if (!await next.isVisible() || !await next.isEnabled()) break;
      if (inspected >= 20 || Date.now() >= deadline) break;
      const previous = await signature();
      await assertActive();
      await next.click();
      await waitForChangedRows(previous);
      await verifyYoutubeStudioChannel(page, channelId);
    }
    if (inspected >= 20 || Date.now() >= deadline) break;
  }
  return false;
}

export async function reconcileYoutubeUpload(page: Page, channelId: string, videoId: string,
  request: YoutubeBrowserUpload, assertActive: () => Promise<void>,
  progress: (message: string) => Promise<void> = async () => {},
  recovery?: Pick<YoutubeUploadHost,"checkpoint">) {
  if (!/^UC[A-Za-z0-9_-]{22}$/.test(channelId) || !/^[A-Za-z0-9_-]{11}$/.test(videoId))
    throw new Error("无效的频道或视频编号");
  await assertActive();
  await progress(`正在频道内容中核对视频 ${videoId}`);
  await page.goto(`https://studio.youtube.com/channel/${channelId}/videos/upload`, { waitUntil: "domcontentloaded" });
  await verifyYoutubeStudioChannel(page, channelId);
  await progress(`正在通过 Studio 数据接口核对视频 ${videoId}`);
  const transferOnly = !request.rightsManagement;
  const api = await verifyYoutubeStudioUpload(page, channelId, videoId, request, assertActive, {transferOnly});
  if (api.kind === "confirmed") {
    await assertActive();
    return {videoId};
  }
  // An upload-only task must never re-enter the wizard or save its draft.
  if (transferOnly)
    throw new Error(`网页上传结果待核对，视频编号 ${videoId}。${api.reason}；已停止重复上传。`);
  if (api.kind === "blocked") {
    if (api.canResume && recovery) {
      return resumeYoutubeDraft(page, channelId, videoId, request, {
        assertActive, channelId, checkpoint:recovery.checkpoint, progress:(_,message)=>progress(message),
      });
    }
    throw new Error(`网页上传结果待核对，视频编号 ${videoId}。${api.reason}；已停止重复上传。`);
  }
  await progress(`${api.reason}，正在使用页面核对原视频`);
  if (!await findSavedYoutubeUploadInContent(page, channelId, videoId, request, assertActive, progress)) {
    // The list is paginated, separates Shorts, and can truncate titles. A fresh
    // details page reads the persisted video without depending on list indexing.
    await progress(`列表暂未匹配，正在按编号打开视频 ${videoId} 核对保存状态`);
    await page.goto(`https://studio.youtube.com/video/${videoId}/edit`, { waitUntil: "domcontentloaded" });
    await verifyYoutubeUploadDetails(page, channelId, videoId, request, assertActive);
  }
  await assertActive();
  return { videoId };
}

async function resumeYoutubeDraft(page:Page,channelId:string,videoId:string,request:YoutubeBrowserUpload,host:YoutubeUploadHost) {
  await host.assertActive();
  await host.progress(100,`已确认原草稿的视频和频道，正在继续保存视频 ${videoId}`);
  // Studio's own draft route (u$b/Jlb and Llb in its shipped JS) uses udvid,
  // not the published video's /video/:id/edit route. uds=d opens Details.
  const url=new URL(`https://studio.youtube.com/channel/${channelId}/videos/upload`);
  url.searchParams.set("d","ud");url.searchParams.set("udvid",videoId);url.searchParams.set("uds","d");
  await page.goto(url.href,{waitUntil:"domcontentloaded"});
  await verifyYoutubeStudioChannel(page,channelId);
  const dialog=page.locator("ytcp-uploads-dialog");
  const title=dialog.locator('#title-textarea [contenteditable="true"]');
  await title.waitFor({state:"visible",timeout:30_000});
  await host.assertActive();
  const deadline=Date.now()+15_000;
  let current=await currentDraftId(dialog);
  while(!current&&Date.now()<deadline) {
    await host.assertActive();await page.waitForTimeout(500);current=await currentDraftId(dialog);
  }
  if(current!==videoId) throw new Error(`网页上传结果待核对，视频编号 ${videoId}。恢复页面未显示匹配的原草稿编号，已停止操作。`);
  if((await title.innerText()).replace(/\s+/g," ").trim()!==request.title.replace(/\s+/g," ").trim())
    throw new Error(`网页上传结果待核对，视频编号 ${videoId}。恢复页面的原草稿标题与任务不一致，已停止操作。`);
  await host.assertActive();
  host.checkpoint({videoId,confirmed:false});
  // The read API proved the original media is processed. Never open a picker,
  // resend bytes, or wait for the upload-progress widget (absent on resumed drafts).
  return finishYoutubeUpload(page,request,host,videoId,true);
}

async function verifyYoutubeUploadDetails(page: Page, channelId: string, videoId: string,
  request: YoutubeBrowserUpload, assertActive: () => Promise<void>) {
  const deadline = Date.now() + 30_000;
  const details = page.locator("ytcp-video-details-section");
  const title = details.locator('#title-textarea [contenteditable="true"]');
  const visibility = details.locator("ytcp-video-metadata-visibility #visibility-text");
  const save = details.locator("#save").getByRole("button", { name: /^(保存|Save)$/i });
  const videoLink = details.locator(`a[href="https://youtu.be/${videoId}"], a[href="https://www.youtube.com/watch?v=${videoId}"]`);
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  let reason = "视频详情尚未加载完成，或当前账号无法访问该视频";
  while (Date.now() < deadline) {
    await assertActive();
    if (page.isClosed()) throw new Error(`网页上传结果待核对，视频编号 ${videoId}。核对页面已关闭。`);
    const url = new URL(page.url());
    if (url.origin !== "https://studio.youtube.com")
      throw new Error(`网页上传结果待核对，视频编号 ${videoId}。核对页面已离开 Studio，请检查 Google 登录状态。`);
    // On the video editor, the drawer shows the video title rather than the
    // channel name. Its channel-content back link identifies the owning channel.
    const channels = await page.locator('ytcp-navigation-drawer a[href]').evaluateAll(nodes => nodes.flatMap(node => {
      const url = new URL((node as HTMLAnchorElement).href);
      const match = url.origin === "https://studio.youtube.com"
        ? /^\/channel\/(UC[A-Za-z0-9_-]{22})\/videos(?:\/|$)/.exec(url.pathname) : null;
      return match ? [match[1]] : [];
    }));
    if (channels.some(id => id !== channelId))
      throw new Error(`网页上传结果待核对，视频编号 ${videoId}。视频所属频道与任务绑定频道不同，已停止操作。`);
    const uploadDialog = page.locator("ytcp-uploads-dialog");
    if (!await details.isVisible() && !await uploadDialog.isVisible() &&
      await page.getByText(/^(糟糕[，,]?\s*出了点问题[。.!]?|Oops[,.]?\s*(?:something went wrong)?[.!]?|Something went wrong[.!]?)$/i).filter({visible:true}).count())
      throw new Error(`网页上传结果待核对，视频编号 ${videoId}。Studio 返回“糟糕，出了点问题”错误页，不能据此认定视频未保存；请在任务浏览器中核对所选频道 ${channelId} 的访问身份，已停止重复上传。`);
    if (await uploadDialog.isVisible()) {
      reason = "该视频仍在上传或草稿流程中，请在保留页面完成原草稿，再重试原任务";
    } else if (url.pathname === `/video/${videoId}/edit` && channels.includes(channelId) &&
      await details.isVisible() && await title.isVisible() && await visibility.isVisible() && await save.isVisible()) {
      const actualTitle = normalize(await title.innerText());
      const actualVisibility = normalize(await visibility.innerText());
      if (actualTitle !== normalize(request.title)) {
        reason = `已找到原视频，但完整标题与任务不一致（当前标题：${actualTitle}），请核对原视频`;
      } else if (await details.locator("ytcp-video-metadata-visibility").getByText(/^(草稿|修改草稿|编辑草稿|Draft|Edit draft)$/i).filter({visible:true}).count()) {
        reason = "该视频仍为草稿，请在保留页面完成原草稿，再重试原任务";
      } else if (!visibilityLabels[request.privacy].test(actualVisibility)) {
        reason = `已找到原视频，但公开范围与任务不一致（当前：${actualVisibility}；任务要求：${request.privacy}），请核对原视频`;
      } else if (await save.isDisabled() && await videoLink.first().isVisible()) {
        // Title and visibility were loaded in a fresh document, with no pending
        // edits. A disabled save button alone would not prove a persisted upload.
        await assertActive();
        return;
      } else {
        reason = await save.isDisabled() ? "视频详情尚未显示匹配的视频链接，暂不能确认保存结果"
          : "原视频详情仍有待保存的更改，请在保留页面核对并保存后重试原任务";
      }
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`网页上传结果待核对，视频编号 ${videoId}。${reason}；已停止重复上传。`);
}

export function youtubeUploadPercent(text: string): number | undefined {
  const match = /(?:正在上传|上传中?|upload(?:ing)?)\s*[,，:：….\s]*(?:已完成\s*)?(\d{1,3})(?:\.\d+)?\s*%/i.exec(text);
  return match ? Math.min(100, Number(match[1])) : undefined;
}

async function waitForYoutubeTransfer(page: Page, host: YoutubeUploadHost) {
  const dialog = page.locator("ytcp-uploads-dialog");
  const deadline = Date.now() + 24 * 60 * 60 * 1000;
  let lastPercent: number | undefined;
  await host.progress(undefined, "正在等待视频文件上传完成");
  while (Date.now() < deadline) {
    await host.assertActive();
    const state = await dialog.evaluate(node => {
      const widget = node.querySelector<HTMLElement & {
        uploadingStatus?: string;
        uploadDetails?: {status?: string};
      }>("ytcp-video-upload-progress");
      return {
        transfer: widget?.uploadDetails?.status,
        phase: widget?.uploadingStatus,
        badge: widget?.querySelector("#uploading-badge")?.getAttribute("aria-label"),
        label: widget?.innerText ?? "",
        failed: /上传失败|上传已取消|Upload failed|Upload cancel+ed|Daily upload limit reached|已达到每日上传/i.test(
          (node as HTMLElement).innerText),
      };
    });
    if (state.failed || state.phase === "FAILED" || /^(FAILED|CANCELED)$/.test(state.transfer ?? ""))
      throw new Error("YouTube 上传失败，请查看保留的任务页面");
    // The footer switches to checks/processing while the upload badge continues
    // to describe file transfer. A rounded 100% with a pending transfer isn't final.
    const status = state.badge || state.label;
    const percent = youtubeUploadPercent(status);
    const pending = state.phase === "UPLOADING" || state.transfer === "PENDING";
    const finished = state.transfer === "TRANSFER_COMPLETED" ||
      /^(上传完毕|上传完成|Upload complete)/i.test(status.trim()) ||
      (!state.badge && /^(正在处理|即将开始处理|Processing will begin|Processing.*(?:HD|SD))/i.test(status.trim()));
    if (!pending && finished) return;
    if (percent !== lastPercent) {
      lastPercent = percent;
      await host.progress(percent, status);
    }
    await page.waitForTimeout(1500);
  }
  throw new Error("浏览器上传超时，请核对 Studio 中的视频状态后再处理");
}

async function currentDraftId(dialog: ReturnType<Page["locator"]>) {
  const id = await dialog.evaluate(node => (node as HTMLElement & {videoId?: string}).videoId);
  if (typeof id === "string" && /^[\w-]{11}$/.test(id)) return id;
  const urls = await dialog.locator('a[href], iframe[src], #video-url, #share-url').evaluateAll(nodes => nodes
    .filter(node => !node.closest('[contenteditable], #description-textarea, #title-textarea'))
    .map(node => node instanceof HTMLAnchorElement ? node.href
      : node instanceof HTMLIFrameElement ? node.src
      : node instanceof HTMLInputElement ? node.value : node.textContent?.trim() ?? ""));
  const ids = new Set<string>();
  for (const href of urls) {
    const url = URL.parse(href);
    if (!url || !/^https?:$/.test(url.protocol)) continue;
    let candidate: string | null | undefined;
    if (url.hostname === "youtu.be") candidate = url.pathname.slice(1);
    if (/^(?:www\.|m\.)?youtube\.com$/.test(url.hostname)) {
      candidate = url.pathname === "/watch" ? url.searchParams.get("v")
        : /^\/(?:shorts|live|embed)\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
    }
    if (url.hostname === "studio.youtube.com") candidate = /^\/video\/([\w-]{11})\/edit\/?$/.exec(url.pathname)?.[1];
    if (candidate && /^[\w-]{11}$/.test(candidate)) ids.add(candidate);
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

/** Verification can rebuild the picker. Resolve it afresh until the user returns. */
export async function waitForYoutubeUploadInput(page: Page, host: {
  assertActive(): Promise<void>;
  progress(percent: number | undefined, message: string): Promise<void>;
}) {
  const deadline = Date.now() + 10 * 60_000;
  await host.progress(0, "正在等待视频选择入口；如出现身份验证，请在浏览器中完成，完成后自动继续");
  while (Date.now() < deadline) {
    await host.assertActive();
    if (page.isClosed()) throw new Error("YouTube 上传页面已关闭");
    // Studio's file input is hidden. Its name is not stable across picker versions;
    // do not accidentally select the thumbnail/subtitle inputs in the editor.
    const input = page.locator('ytcp-uploads-dialog input[type="file"][accept*="video"], ytcp-uploads-dialog input[type="file"][name="Filedata"], ytcp-uploads-file-picker input[type="file"]').first();
    try {
      await input.waitFor({state:"attached",timeout:1000});
      return input;
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
    }
  }
  throw new Error("等待 YouTube 视频选择入口超时，请完成身份验证并检查保留的任务页面");
}

/** Use Studio's visible form, retaining the task page on any uncertain result. */
export async function uploadYoutubeInBrowser(page: Page, request: YoutubeBrowserUpload, host: YoutubeUploadHost) {
  await host.assertActive();
  await host.progress(0, "正在打开频道上传页面");
  await page.goto(youtubeStudioUploadUrl(host.channelId ?? ""), { waitUntil: "domcontentloaded" });
  if (host.revalidateChannel) await host.revalidateChannel();
  else await verifyYoutubeStudioChannel(page, host.channelId!);
  const dialog = page.locator("ytcp-uploads-dialog");
  const title = dialog.locator('#title-textarea [contenteditable="true"]');
  await selectYoutubeVideo(page, request.file, host, !request.rightsManagement);
  // Record the draft before editing: a later form error must not permit an
  // automatic retry to create a second upload of the same video.
  let videoId = await currentDraftId(dialog);
  if (videoId) host.checkpoint({videoId,confirmed:false});
  await host.assertActive();
  if (request.rightsManagement) {
    await host.progress(undefined, "正在填写视频详细信息");
    await title.fill(request.title);
  }
  if (!videoId) {
    await host.progress(undefined, "正在等待 YouTube 分配草稿编号");
    const deadline = Date.now() + 90_000;
    while (!videoId && Date.now() < deadline) {
      await host.assertActive();
      videoId = await currentDraftId(dialog);
      if (!videoId) await page.waitForTimeout(500);
    }
    if (!videoId) throw new Error("未能识别当前草稿编号，请在保留的 Studio 页面核对该草稿后再重试");
    host.checkpoint({videoId,confirmed:false});
  }
  if (!request.rightsManagement) {
    await waitForYoutubeTransfer(page, host);
    await host.assertActive();
    host.checkpoint({videoId,confirmed:true});
    await host.progress(100, "视频文件上传完成，未提交发布，正在关闭任务标签页");
    return {videoId};
  }
  return finishYoutubeUpload(page,request,host,videoId);
}

async function finishYoutubeUpload(page:Page,request:YoutubeBrowserUpload,host:YoutubeUploadHost,videoId:string,transferComplete=false) {
  const dialog=page.locator("ytcp-uploads-dialog");
  await host.assertActive();
  // An empty optional description keeps the channel's configured default.
  if (request.description) await dialog.locator('#description-textarea [contenteditable="true"]').fill(request.description);
  await dialog.locator('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]').click();
  if (request.tags.length) {
    const tags=dialog.locator('ytcp-video-metadata-editor-advanced #tags-container input');
    if(!await tags.isVisible()) await dialog.getByText(/^(展开|显示更多|展开更多|Show more)$/i).filter({visible:true}).click();
    await tags.fill(request.tags.join(","));
    await tags.press("Enter");
  }
  // Advance through Studio's actual workflow, including channel-specific steps.
  // Each click must change the step; fixed sleeps can race slow form validation.
  let rightsConfigured = false;
  for (let step = 0; step < 8; step++) {
    await host.assertActive();
    const previous = await dialog.evaluate(node => node.querySelector('#ytcp-uploads-dialog-stepper [role="tab"][aria-selected="true"]')?.getAttribute("test-id")
      ?? String((node as HTMLElement & {workflowStep?:string}).workflowStep ?? ""));
    const rights = dialog.locator("ytcms-video-rights-management-settings");
    if (previous === "RIGHTS_MANAGEMENT" || await rights.isVisible()) {
      await host.progress(undefined, "正在填写并检查权利管理设置");
      await setUploadAsset(page, dialog, request.episode ? request.title : undefined, request.contentIdMatching === true);
      rightsConfigured = true;
    }
    if (await dialog.locator('tp-yt-paper-radio-button[name="PRIVATE"]').isVisible()) break;
    if(!previous) throw new Error("YouTube 未能识别当前上传步骤，请检查保留的任务页面");
    await host.progress(undefined, "正在完成视频资料与上传检查步骤");
    const next=dialog.locator("#next-button"),nativeNext=next.getByRole("button");
    if(await nativeNext.count()) await nativeNext.first().click();
    else await next.click();
    await page.waitForFunction(previousStep => {
      const node = document.querySelector("ytcp-uploads-dialog") as (HTMLElement & {workflowStep?:string}) | null;
      const current=node?.querySelector('#ytcp-uploads-dialog-stepper [role="tab"][aria-selected="true"]')?.getAttribute("test-id")
        ?? String(node?.workflowStep ?? "");
      return !!current && current !== previousStep;
    }, previous, {timeout:30_000});
  }
  if (!rightsConfigured)
    throw new Error("已开启版权维护，但上传向导未显示权利管理步骤，已停止发布，请检查频道权限");
  const privacy = {private:"PRIVATE",unlisted:"UNLISTED",public:"PUBLIC"}[request.privacy];
  await dialog.locator(`tp-yt-paper-radio-button[name="${privacy}"]`).click();
  if (!transferComplete) await waitForYoutubeTransfer(page, host);
  await host.assertActive();
  await host.progress(100, "文件上传完成，正在提交并核对保存结果");
  const done=dialog.locator("#done-button");
  const nativeSubmit=done.getByRole("button");
  // New Studio versions wrap a real, sometimes-disabled button in ytcp-button.
  // Clicking the wrapper can do nothing while still resolving successfully.
  // Target the actual button so Playwright waits for it to become enabled.
  if(await nativeSubmit.count()) await nativeSubmit.first().click();
  else await done.click();
  const submittedAt = Date.now();
  await host.progress(100, "已提交，正在通过 Studio 数据接口核对保存结果");
  const api = host.channelId
    ? await verifyYoutubeStudioUpload(page, host.channelId, videoId, request, host.assertActive, {waitForSave:true}) : undefined;
  if(api?.kind === "blocked" && !api.titleMismatch)
    throw new Error(`网页上传结果待核对，视频编号 ${videoId}。${api.reason}；已停止重复上传。`);
  // Some Studio versions render the result inside a shadow root without exposing
  // the videoId/isStillUploading properties on the dialog element.
  const processingResult = page.locator('ytcp-uploads-still-processing-dialog, tp-yt-paper-dialog, dialog, [role="dialog"]')
    .filter({has:page.getByText(/^(正在处理视频|Video processing|Processing video)$/i)})
    .filter({hasText:/标清\s*[（(]SD[）)]|standard definition|SD quality/i})
    .filter({has:page.getByText(request.title,{exact:true})})
    // A result for another video must never override an API mismatch. Older
    // Studio variants omit the thumbnail, so retain their exact-title fallback.
    .filter({hasNot:page.locator(`img[src*="/vi/"]:not([src*="/vi/${videoId}/"])`)})
    .filter({hasText:request.privacy === "private" ? /私享视频|private video/i : /标清|standard definition|SD quality/i});
  const processingClose = (api?.kind === "blocked"
    ? processingResult.filter({has:page.locator(`img[src*="/vi/${videoId}/"]`)}) : processingResult)
    .getByRole("button",{name:/^(关闭|Close)$/i});
  // The saved-result UI is a fallback when the read-only data query cannot
  // confirm. Both paths must still honor the minimum settle buffer below.
  if (api?.kind !== "confirmed") {
    if (api) await host.progress(100, `${api.reason}，正在使用页面核对保存结果`);
    const completionDialog = api?.kind === "blocked" ? undefined : page.waitForFunction((id) => {
      const processing = document.querySelector("ytcp-uploads-still-processing-dialog") as
        (HTMLElement & {videoId?:string;isStillUploading?:boolean}) | null;
      if (processing && processing.offsetHeight > 0 && processing.videoId === id &&
        processing.isStillUploading === false && /正在处理|仍在处理|processing/i.test(processing.innerText)) return true;
      const share = document.querySelector("ytcp-video-share-dialog");
      return !!share && (share as HTMLElement).offsetHeight > 0 && share.textContent?.includes(id);
    }, videoId, {timeout:30_000});
    try {
      // After submission the read API may still return the previous metadata.
      // Give the matching saved-result popup a chance before treating that
      // snapshot as a conflict. Recovery before submission remains strict.
      await Promise.any([...(api?.kind === "blocked" ? [] : [completionDialog!, Promise.all([
        dialog.waitFor({state:"hidden",timeout:30_000}),
        savedVideoRow(page, videoId, request).waitFor({state:"visible",timeout:30_000}),
      ])]), processingClose.waitFor({state:"visible",timeout:30_000})]);
    } catch (error) {
      if (api?.kind === "blocked") throw new Error(`网页上传结果待核对，视频编号 ${videoId}。${api.reason}；已停止重复上传。`, {cause:error});
      if (!host.channelId) throw new Error(`网页上传结果待核对，视频编号 ${videoId}`, {cause:error});
      await host.assertActive();
      await host.progress(100, "正在频道内容中核对已上传的视频");
      const content = await page.context().newPage();
      await reconcileYoutubeUpload(content, host.channelId, videoId, request, host.assertActive,
        message => host.progress(100, message));
      // Keep unsuccessful verification pages available alongside the task page.
      await closeCompletedPage(content, host.onCleanupWarning);
    }
  }
  await host.assertActive();
  const processing = page.locator("ytcp-uploads-still-processing-dialog");
  if (await processingClose.isVisible()) {
    await processingClose.click();
  } else if (await processing.isVisible() && await processing.evaluate((node, id) =>
    (node as HTMLElement & {videoId?:string}).videoId === id, videoId)) {
    await processing.getByRole("button", {name:/^(关闭|Close)$/}).click();
  }
  await host.progress(100, "视频上传并保存完成，后续画质处理由 YouTube 继续进行");
  await page.waitForTimeout(Math.max(0, 10_000 - (Date.now() - submittedAt)));
  await host.assertActive();
  host.checkpoint({videoId,confirmed:true});
  return {videoId};
}

export async function selectYoutubeVideo(page: Page, file: string, host: Omit<YoutubeUploadHost, "checkpoint">, transferOnly = false) {
  let navigated = false;
  let featureNoticeDismissed = false;
  const featureNotice = page.getByText(/^你已经可以使用此功能[。！!]?$/).first();
  const dismissFeatureNotice = async () => {
    await host.assertActive();
    await page.getByRole("button", {name:/^(知道了|我知道了)$/}).filter({visible:true}).first().click({timeout:10_000});
    featureNoticeDismissed = true;
    await host.progress(0, "已关闭功能开通成功提示，继续上传视频");
  };
  // The confirmation can appear after the picker is ready, even while its
  // button is waiting for an overlay to stop intercepting pointer events.
  await page.addLocatorHandler(featureNotice, dismissFeatureNotice);
  const onNavigation = (frame: ReturnType<Page["mainFrame"]>) => {
    if (frame === page.mainFrame()) navigated = true;
  };
  page.on("framenavigated", onNavigation);
  try {
    const sendFile = async () => {
      await waitForYoutubeUploadInput(page, host);
      await host.assertActive();
      await host.progress(0, "正在将视频文件交给 YouTube");
      navigated = false;
      featureNoticeDismissed = false;
      // Go through the component's own click handler. Capture the exact input
      // opened by Studio instead of assigning to a potentially stale hidden one.
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", {timeout:30_000}),
        page.locator('ytcp-uploads-file-picker #select-files-button').getByRole("button").click({timeout:30_000}),
      ]);
      host.beforeFileTransfer?.();
      await chooser.setFiles(file, {timeout:60_000});
      const selected = await chooser.element().evaluate((node) => {
        const files = (node as HTMLInputElement).files;
        return files?.length ? {name:files[0].name,size:files[0].size} : null;
      }).catch(() => null);
      await host.progress(0, selected
        ? `YouTube 文件选择器已收到视频：${selected.name}（${selected.size} 字节），等待视频详情`
        : "文件选择器已返回，等待 YouTube 接收视频；如出现身份验证，请完成验证");
    };
    await sendFile();
    const deadline = Date.now() + 10 * 60_000;
    let recoveries = 0;
    const ready = transferOnly
      ? page.locator('ytcp-uploads-dialog ytcp-video-upload-progress, ytcp-uploads-dialog #title-textarea [contenteditable="true"]').filter({visible:true}).first()
      : page.locator('ytcp-uploads-dialog #title-textarea [contenteditable="true"]');
    while (Date.now() < deadline) {
      await host.assertActive();
      if (await featureNotice.isVisible()) await dismissFeatureNotice();
      try {
        await ready.waitFor({state:"visible",timeout:1000});
        return;
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
      }
      const picker = page.locator('ytcp-uploads-file-picker');
      // A completed feature confirmation can reset the picker without navigation.
      // Never resend merely because processing/the network is slow.
      if ((navigated || featureNoticeDismissed) && await picker.isVisible()) {
        const empty = await picker.locator('input[type="file"]').evaluateAll(
          nodes => nodes.length === 1 && (nodes[0] as HTMLInputElement).files?.length === 0,
        );
        if (empty) {
          if (++recoveries > 2) throw new Error("YouTube 身份验证后反复清空视频选择，请检查保留的任务页面");
          if (!host.revalidateChannel) throw new Error("页面跳转后需要重新核对上传频道，请重试任务");
          await host.revalidateChannel();
          await host.progress(0, "身份验证返回后视频选择已丢失，频道核对通过，正在重新选择视频");
          await sendFile();
        }
      }
    }
    throw new Error("YouTube 未进入视频详情：文件选择或身份验证尚未完成，请检查保留的上传页面");
  } finally {
    page.off("framenavigated", onNavigation);
    await page.removeLocatorHandler(featureNotice);
  }
}
