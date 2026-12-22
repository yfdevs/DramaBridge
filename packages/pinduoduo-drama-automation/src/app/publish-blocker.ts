import type { Page } from "playwright";

/** Account-level publishing restrictions are outside individual video cards. */
export async function readPinduoduoPublishBlocker(page: Page): Promise<string | undefined> {
  const notices = page.getByText(/实名认证|全剧不予分发|暂无发布权限|没有发布权限|账号.*(?:封禁|限制发布)/);
  for (const notice of await notices.all()) {
    if (!(await notice.isVisible())) continue;
    const text = (await notice.innerText()).trim();
    // Read the visible notice itself, never a video's description or script.
    if (text.length > 500 || await notice.evaluate(el => !!el.closest('textarea,input,[contenteditable="true"]'))) continue;
    if (/实名/.test(text) && /请先|按要求完成|尚未|未完成|需要|需完成/.test(text))
      return `发布失败：账号未完成实名认证。平台提示：${text}`;
    if (/全剧不予分发|暂无发布权限|没有发布权限|账号.*(?:封禁|限制发布)/.test(text))
      return `发布失败：${text}`;
  }
}

export async function assertPinduoduoPublishAllowed(page: Page) {
  const reason = await readPinduoduoPublishBlocker(page);
  if (reason) throw Error(reason);
}
