import type { Page } from "playwright";

/** Inspect the existing page in place. Only the result flags leave the browser. */
export function readLoginSignals(page: Page, qrSelector?: string) {
  return page.locator("body").evaluate((body, selector) => {
    const text = document.body.innerText.slice(0, 16_000);
    const prompt = Array.from(body.querySelectorAll(
      selector ? 'input[type="password"], ' + selector : 'input[type="password"]',
    )).some(element => element.getClientRects().length && getComputedStyle(element).visibility !== "hidden");
    return {
      ready: document.readyState !== "loading" && Boolean(text.trim()),
      verification: /安全验证|身份验证|滑块验证|请完成验证|扫码验证|验证您的身份|verify (?:your identity|it.s you)/i.test(text),
      login: prompt || /扫码登录|扫描二维码登录|请(?:先)?登录|未登录|重新登录|登录(?:已|状态)?(?:失效|过期)|密码登录|短信登录|登录淘宝|登录微博|^\s*(?:登录|sign in|log in)\s*$|sign in to (?:continue|youtube)/im.test(text),
      accountSwitcher: /(?:^|\s)切换\s+去工作台(?:\s|$)/.test(text),
      authenticated: /退出登录|(?:退出|切换)(?:当前)?[账帐]号|注销登录|sign out/i.test(text),
      workspace: /短剧管理|剧集管理|剧目管理|内容管理|作品管理|合集管理|发布短剧|新建剧集|频道信息中心|channel dashboard/i.test(text),
      error: /页面不存在|暂无权限|无权访问|网络异常|访问被拒绝|access denied|page not found/i.test(text),
    };
  }, qrSelector, { timeout: 1_500 });
}
