import { z } from "zod";

export class PinduoduoReadError extends Error {
  constructor(readonly code: string, stage: string, message: string) {
    super(`${stage}失败：${message}${code ? `（平台码 ${code}）` : ""}`);
  }
}

export function parsePinduoduoRead<T>(schema: z.ZodType<T>, body: unknown, stage: string): T {
  if (body && typeof body === "object" && "success" in body && body.success === false) {
    const fields = body as Record<string, unknown>;
    const rawCode = fields.error_code ?? fields.errorCode;
    const code = typeof rawCode === "number" || typeof rawCode === "string" ? String(rawCode).slice(0, 30) : "";
    const message = [fields.error_msg, fields.errorMsg, fields.message].find(value => typeof value === "string" && value.trim());
    throw new PinduoduoReadError(code, stage, typeof message === "string" ? message.replace(/https?:\/\/\S+/g, "[地址]").slice(0, 200) : "平台未提供原因");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") || "响应";
    throw new Error(`${stage}返回格式异常（${field}），请检查平台数据`);
  }
  return parsed.data;
}
