import type { Page } from "playwright";

export type YoutubeBrowserUpload = { file: string; title: string; description: string; tags: string[]; privacy: "private" | "unlisted" | "public"; uploadKey: string };
export type YoutubeUploadCheckpoint = { videoId: string; confirmed: boolean };

export function youtubeUploadPercent(text: string): number | undefined {
  const match = /(?:上传|upload)[^\n%]{0,100}?(\d{1,3})(?:\.\d+)?\s*%/i.exec(text);
  return match ? Math.min(100, Number(match[1])) : undefined;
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
  checkpoint(value: YoutubeUploadCheckpoint): void;
}) {
  await host.assertActive();
  await host.progress(0, "正在打开频道上传页面");
  await page.getByRole("button", {name:/^(创建|Create)$/}).click();
  await page.getByText(/^(上传视频|Upload videos)$/).filter({visible:true}).click();
  const dialog = page.locator("ytcp-uploads-dialog");
  const title = dialog.locator('#title-textarea [contenteditable="true"]');
  await selectYoutubeVideo(page, request.file, host);
  // Record the draft before editing: a later form error must not permit an
  // automatic retry to create a second upload of the same video.
  const videoLink = dialog.locator('a[href*="youtu.be/"]').first();
  await videoLink.waitFor({state:"attached",timeout:90_000});
  const href = await videoLink.getAttribute("href");
  const videoId = href && /youtu\.be\/([A-Za-z0-9_-]{11})/.exec(href)?.[1];
  if (!videoId) throw new Error("未能识别新视频编号，已停止提交，请核对上传草稿");
  host.checkpoint({videoId,confirmed:false});
  await host.assertActive();
  await host.progress(undefined, "正在填写视频详细信息");
  await title.fill(request.title);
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
  const submittedAt = Date.now();
  await dialog.locator("#done-button").click();
  // Success requires Studio's saved-result UI and the minimum settle buffer.
  await page.waitForFunction((id) => {
    const processing = document.querySelector("ytcp-uploads-still-processing-dialog") as
      (HTMLElement & {videoId?:string;isStillUploading?:boolean}) | null;
    // Studio shows this completion dialog while server-side transcoding is
    // pending. It belongs to the submitted video and must not still be uploading.
    if (processing && processing.offsetHeight > 0 && processing.videoId === id &&
      processing.isStillUploading === false && /正在处理|仍在处理|processing/i.test(processing.innerText)) return true;
    const share = document.querySelector("ytcp-video-share-dialog");
    if (share && (share as HTMLElement).offsetHeight > 0 && share.textContent?.includes(id)) return true;
    const row = document.querySelector(`ytcp-video-row a[href*="/video/${id}/"]`);
    const upload = document.querySelector("ytcp-uploads-dialog");
    return !!row && (!upload || !(upload as HTMLElement).offsetHeight);
  }, videoId, {timeout:180_000});
  await page.waitForTimeout(Math.max(0, 10_000 - (Date.now() - submittedAt)));
  await host.assertActive();
  const processing = page.locator("ytcp-uploads-still-processing-dialog");
  if (await processing.isVisible() && await processing.evaluate((node, id) =>
    (node as HTMLElement & {videoId?:string}).videoId === id, videoId)) {
    await processing.getByRole("button", {name:/^(关闭|Close)$/}).click();
  }
  host.checkpoint({videoId,confirmed:true});
  await host.progress(100, "视频上传并保存完成，后续画质处理由 YouTube 继续进行");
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
