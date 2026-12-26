import { StatusTag, type StatusTone } from "@/components/ui/status-tag";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { CollectionLoginState } from "@/platforms/shared/collection-accounts";

export const loginLabels = {
  "not-logged-in": { label: "未登录", hint: "点击“登录”，在浏览器中完成登录。", tone: "waiting" },
  "login-required": { label: "需登录", hint: "请点击“登录”，在平台页面完成扫码或登录。", tone: "waiting" },
  "verification-required": { label: "需验证", hint: "请点击“登录”，在浏览器中完成安全验证。", tone: "waiting" },
  "rate-limited": { label: "验证限频", hint: "平台提示操作过于频繁，请稍后再试。请勿连续刷新滑块或重复获取验证码。", tone: "error" },
  "logged-in": { label: "已登录", hint: "浏览器页面或平台接口最近已确认登录。", tone: "success" },
  "last-logged-in": { label: "上次已登录", hint: "浏览器已关闭，当前登录状态尚未确认。", tone: "neutral" },
  unknown: { label: "待确认", hint: "暂时无法确认登录状态，请点击“登录”查看平台页面。", tone: "neutral" },
  checking: { label: "检查中…", hint: "正在读取本机的登录状态。", tone: "active" },
} as const;

export function LoginStatus({ state, label: customLabel, hint: customHint, tone }: { state?: CollectionLoginState; label?: string; hint?: string; tone?: StatusTone }) {
  const { label, hint, tone: defaultTone } = loginLabels[state ?? "checking"];
  return (
    <Tooltip>
      <TooltipTrigger render={<StatusTag tabIndex={0} tone={tone ?? defaultTone} className="cursor-help" />}>
        {customLabel ?? label}
      </TooltipTrigger>
      <TooltipContent>{customHint ?? hint}</TooltipContent>
    </Tooltip>
  );
}
