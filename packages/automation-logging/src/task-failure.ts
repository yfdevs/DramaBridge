import { splitAiRequestDiagnostics } from "./error-layout.js";

const separator = "\n\n【错误堆栈】\n";
const reportLimit = 10_000;
export const ansiEscapePattern = new RegExp(String.fromCharCode(27) + "\\[[0-?]*[ -/]*[@-~]", "g");

// Callbacks may format the summary again. Keep frames and Playwright call logs
// out of code extraction, translation and browser-closed classification.
export function splitTaskFailure(value: string) {
  const index = value.indexOf(separator);
  if (index < 0) return { summary: value, details: "" };
  const { message, diagnostics } = splitAiRequestDiagnostics(value.slice(index + separator.length));
  return { summary: [value.slice(0, index), ...diagnostics].join("\n\n"), details: message };
}

function limit(text: string, length: number) {
  return text.length <= length ? text : text.slice(0, Math.max(0, length - 1)).trimEnd() + "…";
}

function redact(text: string) {
  return text
    .replace(ansiEscapePattern, "")
    .replace(/(?:https?|wss?):\/\/[^\s"'<>，；。）]+/gi, "[链接已隐藏]")
    .replace(/data:[^,\s]+;base64,[\w+/=]+/gi, "[数据已隐藏]")
    .replace(/((?:set-cookie|cookie|authorization)["']?\s*[:=]\s*)[^\r\n]*/gi, "$1[REDACTED]")
    .replace(/((?:password|passwd|secret|token|api[-_]?key|signature|提取码|密码|pwd)["']?\s*[:=：]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;，；}]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:Bearer|Basic)\s+\S+|\bsk-[\w-]{12,}/gi, "[REDACTED]")
    .replace(/(?:file:\/\/\/)?(?:[a-z]:[\\/](?:Users|用户)|\/(?:Users|home))[\\/][^\\/\s]+/gi, "~")
    .replace(/(^|\s|\()(?:file:\/\/\/)?(?:[a-z]:[\\/]|\/|~[\\/])[^()\r\n]*?[\\/](?=(?:packages|dist-electron(?:-dev)?|node_modules)[\\/])/gim, "$1")
    .replace(/(\b(?:fill|type)\s+)(?:"[^"\r\n]*"|'[^'\r\n]*')/gi, "$1[REDACTED]");
}

export function appendTaskFailureDetails(summary: string, details: string | ((available: number) => string)) {
  // AI attachments have their own wire format and must remain intact.
  const { message, diagnostics } = splitAiRequestDiagnostics(summary);
  const safe = redact(message);
  // Keep the trailing version labels and error codes when shortening a long summary.
  const maxBody = details ? reportLimit - 1_500 : reportLimit;
  const body = safe.length > maxBody ? limit(safe, maxBody - 1_001) + "\n" + safe.slice(-1_000) : safe;
  const available = Math.min(6_000, reportLimit - body.length - separator.length);
  const trace = typeof details === "string" ? details : details(available);
  const report = trace ? body + separator + limit(redact(trace), available) : body;
  return [report, ...diagnostics].join("\n\n");
}

function describeFailure(error: unknown, budget: number) {
  const chain: Array<{ message: string; stack: string }> = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current != null && !seen.has(current) && chain.length < 8) {
    seen.add(current);
    if (typeof current !== "object") {
      if (typeof current === "string" || typeof current === "number" || typeof current === "boolean" || typeof current === "bigint") {
        chain.push({ message: String(current), stack: "" });
      }
      break;
    }
    const { name, message, stack, cause, code, status } = current as Partial<Error> & {
      code?: unknown; status?: unknown;
    };
    const raw = typeof message === "string" ? splitAiRequestDiagnostics(message).message : "";
    const fields = [
      typeof code === "string" || typeof code === "number" ? "code=" + code : "",
      typeof status === "number" ? "HTTP " + status : "",
    ].filter(Boolean);
    const frames = typeof stack === "string" ? stack.split(/\r?\n/).filter(line => /^\s*at\s/.test(line)) : [];
    if (raw || frames.length || fields.length) {
      chain.push({
        message: [typeof name === "string" ? name : "Error", ...fields].join(" ") + ": " + raw,
        stack: frames.slice(0, 12).join("\n"),
      });
    }
    current = cause;
  }
  // Give each cause space for its first frames even after a long browser log.
  const causeSeparator = "\n由以下异常引起\n";
  const share = Math.floor(budget / Math.max(1, chain.length)) - causeSeparator.length;
  return chain.map(({ message, stack }) => {
    const header = limit(redact(message), stack ? Math.floor(share / 2) : share);
    return stack ? header + "\n" + limit(redact(stack), share - header.length) : header;
  }).join(causeSeparator);
}

/** Only attach diagnostics to the backend report. Keep local status text short. */
export function withTaskFailureDiagnostics(
  summary: string,
  error: unknown,
  stage: string,
  failures?: ReadonlyArray<{ label: string; error: unknown }>,
): string {
  return appendTaskFailureDetails(summary, available => {
    const entries = failures?.length ? failures : [{ label: "", error }];
    const heading = "失败阶段：" + stage + "\n";
    const budget = Math.floor((available - heading.length) / entries.length) - 2;
    const details = entries.map(entry => {
      try {
        const label = entry.label ? limit(redact(entry.label), Math.min(100, Math.floor(budget / 3))) + "\n" : "";
        return label + describeFailure(entry.error, budget - label.length);
      } catch {
        // A custom stack getter must never prevent the failure callback.
        return "";
      }
    }).filter(Boolean).join("\n\n");
    return details ? heading + details : "";
  });
}
