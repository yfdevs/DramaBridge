import type { Page, Request, Response } from "playwright";

type ApiAttempt = {
  path: string;
  requestedAt: string;
  httpStatus?: number;
  code?: string | number;
  ret?: string | number;
  message?: string;
  networkError?: string;
  bodyUnavailable?: boolean;
};

export type EpisodeSubmitTrace = {
  cid: string;
  saved: number;
  total: number;
  submitAttemptedAt?: string;
  submitClickedAt?: string;
  confirmationSeenAt?: string;
  confirmationAttemptedAt?: string;
  confirmationClickedAt?: string;
  pageError?: string;
  detailCounts?: string;
  detailCheckError?: string;
  attempts: ApiAttempt[];
};

const traces = new WeakMap<Page, EpisodeSubmitTrace>();

export function episodeSubmitDetails(page: Page) {
  const trace = traces.get(page);
  if (!trace) return undefined;
  const { saved, ...details } = trace;
  return {
    videoSubmit: {
      ...details,
      expectedSaved: saved,
      confirmationObserved: Boolean(trace.confirmationSeenAt),
      confirmationClicked: Boolean(trace.confirmationClickedAt),
    },
  };
}

export function observeEpisodeSubmit(page: Page, expected: Pick<EpisodeSubmitTrace, "cid" | "saved" | "total">) {
  const trace: EpisodeSubmitTrace = { ...expected, attempts: [] };
  traces.set(page, trace);
  const requests = new Map<Request, ApiAttempt>();
  const pending = new Set<Promise<void>>();
  const onRequest = (request: Request) => {
    const url = new URL(request.url());
    if (request.method() !== "POST" || !["pbaccess.video.qq.com", "access.v.qq.com", "mp.v.qq.com"].includes(url.hostname)
      || url.pathname !== "/trpc.creator_center.backend.VideoFusion/BatchSubmitVideo") return;
    const attempt = { path: url.pathname, requestedAt: new Date().toISOString() };
    requests.set(request, attempt);
    trace.attempts.push(attempt);
  };
  const onResponse = (response: Response) => {
    const attempt = requests.get(response.request());
    if (!attempt) return;
    attempt.httpStatus = response.status();
    const read = (async () => {
      const text = await response.text();
      let body;
      try { body = JSON.parse(text); }
      catch { if (!response.ok()) attempt.message = text.slice(0, 4000); return; }
      if (typeof body?.code === "number" || typeof body?.code === "string") attempt.code = body.code;
      if (typeof body?.ret === "number" || typeof body?.ret === "string") attempt.ret = body.ret;
      const message = [body?.msg, body?.message, body?.errmsg, body?.errMsg, body?.err_msg].find(v => typeof v === "string" && v.length);
      if (message) attempt.message = message.slice(0, 4000);
    })().catch(() => { attempt.bodyUnavailable = true; });
    pending.add(read);
    void read.finally(() => pending.delete(read));
  };
  const onFailure = (request: Request) => {
    const attempt = requests.get(request);
    if (attempt) attempt.networkError = request.failure()?.errorText ?? "请求中断";
  };
  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onFailure);
  return { trace, async stop(verified: boolean) {
    if (verified) traces.delete(page);
    page.off("request", onRequest);
    page.off("response", onResponse);
    page.off("requestfailed", onFailure);
    if (pending.size) await Promise.race([Promise.all(pending), new Promise(resolve => setTimeout(resolve, 1000))]);
  } };
}
