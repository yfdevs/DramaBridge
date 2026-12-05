import type { Page } from "playwright";
import { setUploadAsset } from "./browser-rights.js";
import { verifyYoutubeStudioChannel } from "./studio-verification.js";

export type YoutubeBrowserUpload = { file: string; title: string; description: string; tags: string[]; privacy: "private" | "unlisted" | "public"; uploadKey: string; rightsManagement?: boolean; episode?: boolean };
export type YoutubeUploadCheckpoint = { videoId: string; confirmed: boolean };

const visibilityLabels = {
  private: /^(私享|私密|私人|Private)$/i,
  unlisted: /^(不公开|不公開|非公开|Unlisted)$/i,
  public: /^(公开|公開|Public)$/i,
};

function savedVideoRow(page: Page, videoId: string, request: YoutubeBrowserUpload) {
  const edit = `/video/${videoId}/edit`;
  return page.locator("ytcp-video-row").filter({
    has: page.locator(`a[href="${edit}"], a[href="https://studio.youtube.com${edit}"]`),
  }).filter({ has: page.getByText(request.title, { exact: true }).filter({visible:true}) })
    .filter({ has: page.getByText(visibilityLabels[request.privacy]).filter({visible:true}) })
    .filter({ hasNot: page.getByText(/^(草稿|修改草稿|编辑草稿|Draft|Edit draft)$/i).filter({visible:true}) });
}

export async function reconcileYoutubeUpload(page: Page, channelId: string, videoId: string,
  request: YoutubeBrowserUpload, assertActive: () => Promise<void>) {
  if (!/^UC[A-Za-z0-9_-]{22}$/.test(channelId) || !/^[A-Za-z0-9_-]{11}$/.test(videoId))
    throw new Error("无效的频道或视频编号");
  await assertActive();
  await page.goto(`https://studio.youtube.com/channel/${channelId}/videos/upload`, { waitUntil: "domcontentloaded" });
  await verifyYoutubeStudioChannel(page, channelId);
  try {
    await savedVideoRow(page, videoId, request).waitFor({ state: "visible", timeout: 15_000 });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
    throw new Error(`网页上传结果待核对，视频编号 ${videoId}。频道内容中尚未查到编号、标题和公开范围均一致的已保存视频，已停止重复上传。`);
  }
  await assertActive();
  return { videoId };
}

export function youtubeUploadPercent(text: string): number | undefined {
  const match = /(?:上传|upload)[^\n%]{0,100}?(\d{1,3})(?:\.\d+)?\s*%/i.exec(text);
  return match ? Math.min(100, Number(match[1])) : undefined;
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
export async function uploadYoutubeInBrowser(page: Page, request: YoutubeBrowserUpload, host: {
  assertActive(): Promise<void>;
  revalidateChannel?(): Promise<void>;
  progress(percent: number | undefined, message: string): Promise<void>;
  channelId?: string;
  checkpoint(value: YoutubeUploadCheckpoint): void;
}) {
  await host.assertActive();
  await host.progress(0, "正在打开频道上传页面");
  await page.getByRole("button", {name:/^(创建|Create)$/}).click();
  await page.getByRole("menuitem", {name:/^(上传视频|Upload videos)$/i}).click();
  const dialog = page.locator("ytcp-uploads-dialog");
  const title = dialog.locator('#title-textarea [contenteditable="true"]');
  await selectYoutubeVideo(page, request.file, host);
  // Record the draft before editing: a later form error must not permit an
  // automatic retry to create a second upload of the same video.
  let videoId = await currentDraftId(dialog);
  if (videoId) host.checkpoint({videoId,confirmed:false});
  await host.assertActive();
  await host.progress(undefined, "正在填写视频详细信息");
  await title.fill(request.title);
  if (!videoId) {
    await host.progress(undefined, "标题已填写，正在等待 YouTube 分配草稿编号");
    const deadline = Date.now() + 90_000;
    while (!videoId && Date.now() < deadline) {
      await host.assertActive();
      videoId = await currentDraftId(dialog);
      if (!videoId) await page.waitForTimeout(500);
    }
    if (!videoId) throw new Error("已填写视频标题，但未能识别当前草稿编号，请在保留的 Studio 页面核对该草稿后再重试");
    host.checkpoint({videoId,confirmed:false});
  }
  // An empty optional description keeps the channel's configured default.
  if (request.description) await dialog.locator('#description-textarea [contenteditable="true"]').fill(request.description);
  await dialog.locator('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]').click();
  if (request.tags.length) {
    await dialog.getByText(/^(展开|显示更多|展开更多|Show more)$/i).filter({visible:true}).click();
    await dialog.locator('ytcp-video-metadata-editor-advanced #tags-container input').fill(request.tags.join(","));
    await dialog.locator('ytcp-video-metadata-editor-advanced #tags-container input').press("Enter");
  }
  // Advance through Studio's actual workflow, including channel-specific steps.
  // Each click must change the step; fixed sleeps can race slow form validation.
  for (let step = 0; step < 8; step++) {
    await host.assertActive();
    if (request.rightsManagement) await setUploadAsset(page, dialog, request.episode ? request.title : undefined);
    if (await dialog.locator('tp-yt-paper-radio-button[name="PRIVATE"]').isVisible()) break;
    const previous = await dialog.evaluate(node => String((node as HTMLElement & {workflowStep?:string}).workflowStep ?? ""));
    await host.progress(undefined, "正在完成视频资料与上传检查步骤");
    await dialog.locator("#next-button").click();
    await page.waitForFunction(previousStep => {
      const node = document.querySelector("ytcp-uploads-dialog") as (HTMLElement & {workflowStep?:string}) | null;
      return !!node && String(node.workflowStep ?? "") !== previousStep;
    }, previous, {timeout:30_000});
  }
  const privacy = {private:"PRIVATE",unlisted:"UNLISTED",public:"PUBLIC"}[request.privacy];
  await dialog.locator(`tp-yt-paper-radio-button[name="${privacy}"]`).click();
  await host.progress(undefined, "视频资料已填写，正在等待文件上传完成");
  const deadline = Date.now() + 24 * 60 * 60 * 1000;
  let lastPercent: number | undefined;
  // File transfer and server processing are distinct. Only transfer completion
  // permits moving to the final form; a percentage alone never proves saving.
  while (Date.now() < deadline) {
    await host.assertActive();
    const text = await dialog.innerText();
    const uploadStatus = await dialog.locator("ytcp-video-upload-progress").innerText();
    const percent = youtubeUploadPercent(uploadStatus);
    if (percent !== lastPercent) { lastPercent = percent; await host.progress(percent, uploadStatus || "正在通过浏览器上传视频"); }
    if (/(上传失败|上传已取消|Upload failed|Upload canceled|Daily upload limit reached|已达到每日上传)/i.test(text)) throw new Error("YouTube 上传失败，请查看保留的任务页面");
    if (/(上传完毕|上传完成|Upload complete|Checks complete|检查完毕|正在处理|即将开始处理|Processing will begin|Processing.*(?:HD|SD))/i.test(uploadStatus)) break;
    await page.waitForTimeout(1500);
  }
  if (Date.now() >= deadline) throw new Error("浏览器上传超时，请核对 Studio 中的视频状态后再处理");
  await host.assertActive();
  await host.progress(100, "文件上传完成，正在提交并核对保存结果");
  await dialog.locator("#done-button").click();
  const submittedAt = Date.now();
  // Some Studio versions render the result inside a shadow root without exposing
  // the videoId/isStillUploading properties on the dialog element.
  const processingClose = page.locator('ytcp-uploads-still-processing-dialog, tp-yt-paper-dialog, dialog, [role="dialog"]')
    .filter({has:page.getByText(/^(正在处理视频|Video processing|Processing video)$/i)})
    .filter({hasText:/标清\s*[（(]SD[）)]|standard definition|SD quality/i})
    .filter({has:page.getByText(request.title,{exact:true})})
    .getByRole("button",{name:/^(关闭|Close)$/i});
  // Success requires Studio's saved-result UI and the minimum settle buffer.
  const completionDialog = page.waitForFunction((id) => {
    const processing = document.querySelector("ytcp-uploads-still-processing-dialog") as
      (HTMLElement & {videoId?:string;isStillUploading?:boolean}) | null;
    if (processing && processing.offsetHeight > 0 && processing.videoId === id &&
      processing.isStillUploading === false && /正在处理|仍在处理|processing/i.test(processing.innerText)) return true;
    const share = document.querySelector("ytcp-video-share-dialog");
    return !!share && (share as HTMLElement).offsetHeight > 0 && share.textContent?.includes(id);
  }, videoId, {timeout:30_000});
  try {
    await Promise.any([completionDialog, processingClose.waitFor({state:"visible",timeout:30_000}), Promise.all([
      dialog.waitFor({state:"hidden",timeout:30_000}),
      savedVideoRow(page, videoId, request).waitFor({state:"visible",timeout:30_000}),
    ])]);
  } catch (error) {
    if (!host.channelId) throw new Error(`网页上传结果待核对，视频编号 ${videoId}`, {cause:error});
    await host.assertActive();
    await host.progress(100, "正在频道内容中核对已上传的视频");
    const content = await page.context().newPage();
    try {
      await reconcileYoutubeUpload(content, host.channelId, videoId, request, host.assertActive);
    } finally {
      await content.close();
    }
  }
  await host.assertActive();
  host.checkpoint({videoId,confirmed:true});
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
  return {videoId};
}

export async function selectYoutubeVideo(page: Page, file: string, host: {
  assertActive(): Promise<void>;
  revalidateChannel?(): Promise<void>;
  progress(percent: number | undefined, message: string): Promise<void>;
}) {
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
    const title = page.locator('ytcp-uploads-dialog #title-textarea [contenteditable="true"]');
    while (Date.now() < deadline) {
      await host.assertActive();
      if (await featureNotice.isVisible()) await dismissFeatureNotice();
      try {
        await title.waitFor({state:"visible",timeout:1000});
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
