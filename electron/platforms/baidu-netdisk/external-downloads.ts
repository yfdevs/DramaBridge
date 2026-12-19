import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Cause, Effect, Fiber } from "effect";

export const externalDownloadSchema = z
  .object({
    requestId: z.string().trim().min(1).max(128),
    shareText: z
      .string()
      .trim()
      .min(1)
      .max(4_096)
      .refine(
        (value) => /https?:\/\/pan\.baidu\.com\/s\//i.test(value),
        "请输入有效的百度网盘分享链接",
      )
      .refine(
        (value) =>
          /[?&]pwd=[^&#\s]+/u.test(value) ||
          /(?:提取码|密码|pwd)[:：\s]*[a-zA-Z0-9]{4}/u.test(value),
        "请在百度网盘分享链接中携带 pwd 参数，或在分享文本中提供提取码",
      ),
    resourceName: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine(
        (value) =>
          !/[<>:"/\\|?*]/u.test(value) &&
          !Array.from(value).some((character) => character.codePointAt(0)! < 32) &&
          !/[. ]$/u.test(value) &&
          !/^(?:\.|\.\.|CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(value),
        "资源名称不能包含路径或非法文件名",
      ),
    episodeCount: z.number().int().positive().max(10_000).optional(),
    inferEpisodeCount: z.boolean().default(false),
    downloadEpisodeVideos: z.boolean().default(true),
    downloadAssetMaterials: z.boolean().default(true),
    requiredPosterImages: z.number().int().min(0).max(100).default(0),
    timeoutSeconds: z.number().positive().max(86_400).default(3_600),
    callbackUrl: z
      .string()
      .trim()
      .url()
      .max(2_048)
      .refine((value) => {
        try {
          const url = new URL(value);
          return (
            ["http:", "https:"].includes(url.protocol) &&
            !url.username &&
            !url.password &&
            !url.hash
          );
        } catch {
          return false;
        }
      }, "回调地址必须是有效的 HTTP 或 HTTPS 地址，且不能包含账号密码或片段")
      .optional(),
  })
  .strict()
  .refine(
    (value) => !value.downloadEpisodeVideos || value.episodeCount || value.inferEpisodeCount,
    {
      message: "下载视频时需提供 episodeCount，或设置 inferEpisodeCount=true",
    },
  );

export type ExternalDownloadRequest = z.infer<typeof externalDownloadSchema>;
export type ExternalDownloadTask = {
  submittedViaMcp?: true;
  requesterPlatform?: "youtube-drama";
  taskId: string;
  attempt: number;
  request: ExternalDownloadRequest;
  fingerprint: string;
  status: "queued" | "running" | "completed" | "failed" | "timed_out" | "interrupted";
  createdAt: string;
  updatedAt: string;
  deadlineAt: string;
  result?: unknown;
  error?: { code: string; message: string };
  callback?: { status: "pending" | "delivered" | "failed"; attempts: number; error?: string };
};
export interface ExternalDownloadTaskStore {
  list(): ExternalDownloadTask[];
  get(taskId: string): ExternalDownloadTask | undefined;
  findRequest(requestId: string): ExternalDownloadTask | undefined;
  save(task: ExternalDownloadTask): void;
}

export class ExternalApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function isExternalTaskActive(task: ExternalDownloadTask) {
  return task.status === "queued" || task.status === "running";
}

export class ExternalDownloads {
  private readonly slots: Effect.Semaphore;
  private readonly jobs = new Map<string, Fiber.RuntimeFiber<void, never>>();
  private closed = false;
  private aborters = new Map<string, AbortController>();
  private listeners = new Map<string, Set<(task: ExternalDownloadTask) => void>>();
  private readonly callbackJobs = new Map<string, Fiber.RuntimeFiber<void, never>>();

  constructor(
    readonly store: ExternalDownloadTaskStore,
    private readonly download: (
      request: ExternalDownloadRequest,
      signal: AbortSignal,
      requesterPlatform?: "youtube-drama",
    ) => Promise<unknown>,
    private readonly notify?: (task: ExternalDownloadTask, signal: AbortSignal) => Promise<void>,
    private readonly callbackRetryDelayMs = 1_000,
    private readonly resultAvailable: (task: ExternalDownloadTask) => boolean = () => true,
    concurrency = 1,
  ) {
    if (!Number.isInteger(concurrency) || concurrency < 1)
      throw new RangeError("下载并发数必须是正整数");
    this.slots = Effect.runSync(Effect.makeSemaphore(concurrency));
    // An application restart cannot prove that an in-flight workflow completed.
    for (const task of store.list().filter(isExternalTaskActive)) {
      this.finish(task.taskId, "interrupted", {
        code: "APPLICATION_RESTARTED",
        message: "应用已重启，请调用重试接口重新校验并继续下载",
      });
    }
    for (const task of store.list().filter((task) => task.callback?.status === "pending"))
      void this.deliver(task.taskId);
  }

  submit(value: unknown, requesterPlatform?: "youtube-drama" | "mcp") {
    if (this.closed) throw new ExternalApiError(503, "SERVICE_STOPPED", "服务已停止");
    const parsed = externalDownloadSchema.safeParse(value);
    if (!parsed.success)
      throw new ExternalApiError(
        400,
        "INVALID_REQUEST",
        parsed.error.issues.map((issue) => issue.message).join("；"),
      );
    const request = parsed.data;
    const fingerprint = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    const existing = this.store.findRequest(request.requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint || (existing.submittedViaMcp ? "mcp" : existing.requesterPlatform) !== requesterPlatform)
        throw new ExternalApiError(409, "REQUEST_ID_CONFLICT", "相同 requestId 的请求参数不一致");
      return { task: this.getAvailable(existing.taskId), created: false };
    }
    const now = Date.now();
    const task: ExternalDownloadTask = {
      taskId: randomUUID(),
      ...(requesterPlatform === "mcp" ? { submittedViaMcp: true } : { requesterPlatform }),
      attempt: 1,
      request,
      fingerprint,
      status: "queued",
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      deadlineAt: new Date(now + request.timeoutSeconds * 1_000).toISOString(),
    };
    this.store.save(task);
    this.enqueue(task);
    return { task: this.store.get(task.taskId)!, created: true };
  }

  retry(taskId: string, requesterPlatform?: "youtube-drama") {
    if (this.closed) throw new ExternalApiError(503, "SERVICE_STOPPED", "服务已停止");
    const task = this.get(taskId);
    if (isExternalTaskActive(task) || (task.status === "completed" && this.resultAvailable(task)))
      return task;
    if (this.jobs.has(taskId))
      throw new ExternalApiError(409, "TASK_STOPPING", "任务正在结束旧操作，请稍后重试");
    const now = Date.now();
    const next: ExternalDownloadTask = {
      ...task,
      requesterPlatform: requesterPlatform ?? task.requesterPlatform,
      attempt: task.attempt + 1,
      status: "queued",
      error: undefined,
      result: undefined,
      callback: undefined,
      updatedAt: new Date(now).toISOString(),
      deadlineAt: new Date(now + task.request.timeoutSeconds * 1_000).toISOString(),
    };
    this.store.save(next);
    this.enqueue(next);
    return this.get(taskId);
  }

  get(taskId: string) {
    const task = this.store.get(taskId);
    if (!task) throw new ExternalApiError(404, "TASK_NOT_FOUND", "未找到下载任务");
    return task;
  }

  getAvailable(taskId: string) {
    const task = this.get(taskId);
    if (task.status !== "completed" || this.resultAvailable(task) || this.closed) return task;
    // Do not race a completion callback while its original workflow is unwinding.
    if (this.jobs.has(taskId)) return { ...task, status: "running" as const, result: undefined };
    return this.retry(taskId);
  }

  async wait(taskId: string, signal?: AbortSignal): Promise<ExternalDownloadTask> {
    if (signal?.aborted) throw new ExternalApiError(503, "SERVICE_STOPPED", "接口服务已关闭");
    const current = this.get(taskId);
    if (!isExternalTaskActive(current)) return current;
    return new Promise((resolve, reject) => {
      const listeners = this.listeners.get(taskId) ?? new Set();
      this.listeners.set(taskId, listeners);
      const cleanup = () => {
        listeners.delete(done);
        if (!listeners.size) this.listeners.delete(taskId);
        signal?.removeEventListener("abort", aborted);
      };
      const done = (task: ExternalDownloadTask) => {
        cleanup();
        resolve(task);
      };
      const aborted = () => {
        cleanup();
        reject(
          new ExternalApiError(
            503,
            "SERVICE_STOPPED",
            "接口服务已关闭，下载任务仍可在重新开启后查询",
          ),
        );
      };
      listeners.add(done);
      signal?.addEventListener("abort", aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }

  close() {
    this.closed = true;
    for (const task of this.store.list().filter(isExternalTaskActive)) {
      this.finish(task.taskId, "interrupted", {
        code: "APPLICATION_STOPPED",
        message: "应用已退出，请重试任务",
      });
      this.aborters.get(task.taskId)?.abort(new Error("APPLICATION_STOPPED"));
    }
    for (const fiber of this.jobs.values()) Effect.runFork(Fiber.interruptFork(fiber));
    for (const fiber of this.callbackJobs.values()) Effect.runFork(Fiber.interruptFork(fiber));
  }

  private enqueue(task: ExternalDownloadTask) {
    const worker = this.slots.withPermits(1)(this.runDownload(task));
    const deadline = Effect.sleep(Math.max(0, Date.parse(task.deadlineAt) - Date.now()));
    const program = Effect.scoped(
      Effect.gen(this, function* () {
        // Register the handle before a synchronous completion can remove it.
        yield* Effect.yieldNow();
        const work = yield* Effect.fork(worker);
        yield* Effect.forkScoped(
          deadline.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                this.finish(
                  task.taskId,
                  "timed_out",
                  {
                    code: "DOWNLOAD_TIMEOUT",
                    message: `下载任务超过 ${task.request.timeoutSeconds} 秒，已超时（包含排队时间）`,
                  },
                  undefined,
                  task.attempt,
                );
                this.aborters.get(task.taskId)?.abort(new Error("DOWNLOAD_TIMEOUT"));
              }),
            ),
            Effect.zipRight(Fiber.interrupt(work)),
          ),
        );
        yield* Fiber.join(work);
      }),
    ).pipe(
      Effect.catchAllCause((cause) =>
        Effect.sync(() => {
          this.finish(
            task.taskId,
            "failed",
            {
              code: "DOWNLOAD_FAILED",
              message: String(Cause.squash(cause)),
            },
            undefined,
            task.attempt,
          );
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          this.jobs.delete(task.taskId);
        }),
      ),
    );
    this.jobs.set(task.taskId, Effect.runFork(program));
  }

  private runDownload(task: ExternalDownloadTask): Effect.Effect<void> {
    return Effect.gen(this, function* () {
      if (this.closed || !isExternalTaskActive(this.get(task.taskId))) return;
      if (Date.now() >= Date.parse(task.deadlineAt)) {
        this.finish(
          task.taskId,
          "timed_out",
          {
            code: "DOWNLOAD_TIMEOUT",
            message: "任务排队已超时",
          },
          undefined,
          task.attempt,
        );
        return;
      }
      yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const aborter = new AbortController();
          this.aborters.set(task.taskId, aborter);
          return aborter;
        }),
        (aborter) =>
          Effect.suspend(() => {
            this.store.save({ ...task, status: "running", updatedAt: new Date().toISOString() });
            // Promise cancellation is cooperative. Keep the permit until the native
            // workflow has actually unwound, even if it ignores its AbortSignal.
            const operation = Effect.async<unknown, unknown>((resume) => {
              let pending: Promise<unknown>;
              try {
                pending = this.download(task.request, aborter.signal, task.requesterPlatform);
              } catch (error) {
                resume(Effect.fail(error));
                return;
              }
              pending.then(
                (value) => resume(Effect.succeed(value)),
                (error) => resume(Effect.fail(error)),
              );
              return Effect.sync(() => aborter.abort(new Error("DOWNLOAD_INTERRUPTED"))).pipe(
                Effect.zipRight(
                  Effect.promise(() =>
                    pending.then(
                      () => undefined,
                      () => undefined,
                    ),
                  ),
                ),
              );
            });
            return operation.pipe(
              Effect.match({
                onFailure: (error) => {
                  const timedOut = Date.now() >= Date.parse(task.deadlineAt);
                  this.finish(
                    task.taskId,
                    timedOut ? "timed_out" : "failed",
                    {
                      code: timedOut ? "DOWNLOAD_TIMEOUT" : "DOWNLOAD_FAILED",
                      message: timedOut
                        ? "下载任务已超时"
                        : error instanceof Error
                          ? error.message
                          : String(error),
                    },
                    undefined,
                    task.attempt,
                  );
                },
                onSuccess: (result) => {
                  if (Date.now() >= Date.parse(task.deadlineAt)) {
                    this.finish(
                      task.taskId,
                      "timed_out",
                      {
                        code: "DOWNLOAD_TIMEOUT",
                        message: "下载任务已超时",
                      },
                      undefined,
                      task.attempt,
                    );
                  } else if (task.requesterPlatform === "youtube-drama" &&
                    !this.resultAvailable({ ...task, status: "completed", result })) {
                    // A freshly invalid result must not requeue itself on every status read.
                    this.finish(task.taskId, "failed", {
                      code: "DOWNLOAD_FAILED",
                      message: "[download-result-missing] 下载结束后本地素材仍不可用，请检查素材目录和清理任务",
                    }, undefined, task.attempt);
                  } else this.finish(task.taskId, "completed", undefined, result, task.attempt);
                },
              }),
            );
          }),
        () =>
          Effect.sync(() => {
            this.aborters.delete(task.taskId);
          }),
      );
    });
  }

  private finish(
    taskId: string,
    status: ExternalDownloadTask["status"],
    error?: ExternalDownloadTask["error"],
    result?: unknown,
    attempt?: number,
  ) {
    const task = this.store.get(taskId);
    if (!task || !isExternalTaskActive(task) || (attempt !== undefined && task.attempt !== attempt))
      return;
    const next: ExternalDownloadTask = {
      ...task,
      status,
      error,
      result,
      updatedAt: new Date().toISOString(),
      callback: task.request.callbackUrl ? { status: "pending", attempts: 0 } : undefined,
    };
    this.store.save(next);
    for (const listener of [...(this.listeners.get(taskId) ?? [])]) listener(next);
    if (next.callback) void this.deliver(taskId);
  }

  private deliver(taskId: string) {
    if (this.closed || !this.notify) return;
    const original = this.get(taskId);
    if (original.callback?.status !== "pending") return;
    const key = `${taskId}:${original.attempt}`;
    if (this.callbackJobs.has(key)) return;
    const notify = this.notify;
    const delivery = Effect.gen(this, function* () {
      yield* Effect.yieldNow();
      for (;;) {
        const task = this.get(taskId);
        if (this.closed || task.attempt !== original.attempt || task.callback?.status !== "pending")
          return;
        if (task.callback.attempts >= 3) {
          this.store.save({ ...task, callback: { ...task.callback, status: "failed" } });
          return;
        }
        const attempts = task.callback.attempts + 1;
        const sending: ExternalDownloadTask = {
          ...task,
          callback: { status: "pending", attempts },
        };
        this.store.save(sending);
        const result = yield* Effect.either(
          Effect.tryPromise({
            try: (signal) => notify(sending, signal),
            catch: (error) => error,
          }),
        );
        const current = this.get(taskId);
        // A late response from a previous attempt must never overwrite a retry.
        if (current.attempt !== original.attempt) return;
        if (result._tag === "Right") {
          this.store.save({ ...current, callback: { status: "delivered", attempts } });
          return;
        }
        this.store.save({
          ...current,
          callback: {
            status: attempts >= 3 ? "failed" : "pending",
            attempts,
            error: result.left instanceof Error ? result.left.message : String(result.left),
          },
        });
        if (attempts >= 3) return;
        yield* Effect.sleep(this.callbackRetryDelayMs * attempts);
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          this.callbackJobs.delete(key);
        }),
      ),
    );
    this.callbackJobs.set(key, Effect.runFork(delivery));
  }
}
