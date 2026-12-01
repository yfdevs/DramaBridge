import { Toaster as DingToaster, toast as dingToast } from "@yusufceng1z/ding-react";
import { formatUserFacingError } from "@dramabridge/automation-logging/error-layout";
import { useEffect, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";

function readableFeedback(send: typeof dingToast.error): typeof dingToast.error {
  return (title, options) => {
    const formatted = formatUserFacingError(title);
    if (!options?.description && (formatted.includes("\n") || formatted.length > 160)) {
      const [summary, ...lines] = formatted.split("\n");
      return send(summary.length <= 100 ? summary : "任务执行失败", { ...options,
        description: summary.length <= 100 ? lines.join("\n").trim() : formatted });
    }
    return send(formatted, { ...options, ...(options?.description ? { description: formatUserFacingError(options.description) } : {}) });
  };
}

export const toast = { ...dingToast, error: readableFeedback(dingToast.error), warning: readableFeedback(dingToast.warning) };

export function Toaster(props: ComponentProps<typeof DingToaster>) {
  const [host, setHost] = useState<HTMLElement>(() => document.body);
  useEffect(() => {
    const updateHost = () => {
      const dialog = [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')]
        .reverse().find(element => !element.matches('[data-slot="popover-content"]') && !element.hasAttribute("data-closed") && !element.closest('[aria-hidden="true"]'));
      setHost(dialog ?? document.body);
    };
    updateHost();
    const observer = new MutationObserver(updateHost);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  // Keep notifications inside active modals, but never inside a non-modal popover:
  // its animated transform would anchor fixed notifications to the small popup.
  // Ding's nested status/alert regions determine announcement priority.
  return createPortal(<div data-base-ui-portal="" aria-live="off" style={{ position: "fixed", inset: 0, zIndex: 2147483647, pointerEvents: "none" }}>
    <DingToaster position="bottom-right" {...props} labels={{ region: "通知", dismiss: "关闭通知", ...props.labels }} />
  </div>, host);
}
