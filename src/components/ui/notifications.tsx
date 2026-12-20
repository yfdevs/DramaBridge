import { Toaster as DingToaster, toast as dingToast } from "@yusufceng1z/ding-react";
import { formatUserFacingError } from "@dramabridge/automation-logging/error-layout";
import type { ComponentProps } from "react";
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
  // A translated dialog would make fixed toasts relative to its own bounds.
  // Keep the live region mounted across modal transitions.
  return createPortal(
    <div
      data-base-ui-portal=""
      aria-live="off"
      style={{ position: "fixed", inset: 0, zIndex: 2147483647, pointerEvents: "none" }}
    >
      <DingToaster
        position="bottom-right"
        {...props}
        labels={{ region: "通知", dismiss: "关闭通知", ...props.labels }}
      />
    </div>,
    document.body,
  );
}
