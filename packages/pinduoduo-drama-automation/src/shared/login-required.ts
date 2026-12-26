import { PinduoduoReadError } from "./read-response.js";

export class PinduoduoLoginRequiredError extends Error {
  readonly code = "PINDUODUO_LOGIN_REQUIRED";
  constructor(message = "拼多多登录已失效，请到「改剧账号」重新登录。该账号任务已暂停。", options?: ErrorOptions) {
    super(message, options);
    this.name = "PinduoduoLoginRequiredError";
  }
}

export function isPinduoduoLoginRequired(error: unknown) {
  return error instanceof PinduoduoLoginRequiredError ||
    (error instanceof PinduoduoReadError && error.code === "40001") ||
    (!!error && typeof error === "object" && "code" in error && error.code === "PINDUODUO_LOGIN_REQUIRED");
}
