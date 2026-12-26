import type { Page, Request, Response } from "playwright";
import { QQ_DRAMA_LOGIN_URL } from "../../../packages/qq-drama-automation/src/shared/constants";

const origin = new URL(QQ_DRAMA_LOGIN_URL).origin;
const frequencyWarning = /(?:操作|验证|请求|发送)(?:过于|太|过)?频繁|(?:验证|请求|发送)次数过多/;

// The Tencent challenge can show a warning before the workspace sends an SMS request.
// Read only visible text matches. A hidden frame can retain a previous warning.
export async function qqVerificationState(page: Page) {
  const challenges = page.locator('iframe[src*="captcha" i], iframe[id*="captcha" i], iframe[title*="验证"]')
    .filter({ visible: true });
  const count = await challenges.count();
  if (count || /^#\/login(?:[/?]|$)/i.test(new URL(page.url()).hash)) {
    if (await page.getByText(frequencyWarning).filter({ visible: true }).count()) return "rate-limited";
    for (let i = 0; i < count; i++) {
      const frame = challenges.nth(i).contentFrame();
      if (await frame.getByText(frequencyWarning).filter({ visible: true }).count().catch(() => 0)) {
        return "rate-limited";
      }
    }
  }
  if (count || await page.getByText(/拖动.{0,6}滑块|滑动.{0,6}拼图/).filter({ visible: true }).count()) {
    return "verification-required";
  }
}

type Result = {
  stage: "短信" | "登录页";
  status: number | null;
  reason: "网络请求失败" | "请求频繁" | "服务端错误" | "HTTP 错误" | "操作繁忙" | "业务错误";
};

// Only emit fixed labels and HTTP status. Login URLs, payloads and messages can contain secrets.
export function observeQqLogin(page: Page, report: (result: Result) => void) {
  const pending = new WeakMap<Request, Result["stage"]>();
  let active = true;
  function start(request: Request) {
    if (!["xhr", "fetch"].includes(request.resourceType())) return;
    const current = new URL(page.url());
    const url = new URL(request.url());
    if (current.origin !== origin || !/^#\/login(?:[/?]|$)/i.test(current.hash) || url.origin !== origin) return;
    pending.set(request, /sms|send[_-]?code|mobile[_-]?code/i.test(url.pathname) ? "短信" : "登录页");
  }
  function failed(request: Request) {
    const stage = pending.get(request);
    if (stage && request.failure()?.errorText !== "net::ERR_ABORTED") {
      report({ stage, status: null, reason: "网络请求失败" });
    }
  }
  async function response(res: Response) {
    const stage = pending.get(res.request());
    if (!stage) return;
    const status = res.status();
    if (status >= 400) {
      report({ stage, status, reason: status === 429 ? "请求频繁" : status >= 500 ? "服务端错误" : "HTTP 错误" });
      return;
    }
    if (!/application\/json/i.test(res.headers()["content-type"] ?? "")) return;
    const data = await res.json().catch(() => null);
    if (!active || !data) return;
    const messages = [data.msg, data.message, data.errmsg].filter(value => typeof value === "string");
    if (messages.some(value => /频繁|次数过多|请求过多/.test(value))) {
      report({ stage, status, reason: "请求频繁" });
    } else if (messages.some(value => /操作繁忙|系统繁忙/.test(value))) {
      report({ stage, status, reason: "操作繁忙" });
    } else if (data.code != null && Number(data.code) !== 0 && Number(data.code) !== 200) {
      report({ stage, status, reason: "业务错误" });
    }
  }
  page.on("request", start);
  page.on("requestfailed", failed);
  page.on("response", response);
  return () => {
    active = false;
    page.off("request", start);
    page.off("requestfailed", failed);
    page.off("response", response);
  };
}
