import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { CollectionLoginState } from "@/platforms/shared/collection-accounts";

const attention = "bg-amber-500/10 text-amber-700 dark:text-amber-400";
const neutral = "text-muted-foreground";
const labels = {
  "not-logged-in": { label: "未登录", hint: "点击“登录”，在浏览器中完成登录。", style: attention },
  "login-required": { label: "需登录", hint: "请点击“登录”，在平台页面完成扫码或登录。", style: attention },
  "verification-required": { label: "需验证", hint: "请点击“登录”，在浏览器中完成安全验证。", style: attention },
  "rate-limited": { label: "验证限频", hint: "平台提示操作过于频繁，请稍后再试。请勿连续刷新滑块或重复获取验证码。", style: attention },
  "logged-in": { label: "已登录", hint: "浏览器页面或平台接口最近已确认登录。", style: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" },
  "last-logged-in": { label: "上次已登录", hint: "浏览器已关闭，当前登录状态尚未确认。", style: neutral },
  unknown: { label: "待确认", hint: "暂时无法确认登录状态，请点击“登录”查看平台页面。", style: neutral },
  checking: { label: "检查中…", hint: "正在读取本机的登录状态。", style: neutral },
};

export function LoginStatus({ state, label: customLabel, hint: customHint }: { state?: CollectionLoginState; label?: string; hint?: string }) {
  const { label, hint, style } = labels[state ?? "checking"];
  return (
    <Tooltip>
      <TooltipTrigger render={<Badge tabIndex={0} variant="secondary" className={`cursor-help font-normal ${style}`} />}>
        {customLabel ?? label}
      </TooltipTrigger>
      <TooltipContent>{customHint ?? hint}</TooltipContent>
    </Tooltip>
  );
}
